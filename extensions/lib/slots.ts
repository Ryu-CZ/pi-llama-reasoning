import { createHash } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveConnection } from "./connection.ts";
import { DISCOVERY_TIMEOUT_MS, fetchLoadedModelProps, fetchLoadedModelSlots, serverRoot, type SlotSnapshot } from "./discovery.ts";
import { isRecord } from "./records.ts";
import { SlotLeases } from "./slot-leases.ts";

function modelKey(ctx: ExtensionContext): string {
  return JSON.stringify([ctx.model?.provider, ctx.model?.api, ctx.model?.baseUrl, ctx.model?.id]);
}

function isLlamaChat(ctx: ExtensionContext): boolean {
  return ctx.model?.provider === "llama.cpp" && ctx.model.api === "openai-completions";
}

function scopeOf(baseUrl: string, modelId: string): string {
  const url = new URL(serverRoot(baseUrl));
  // These names address the same local IPv4 router; other aliases need the same configured URL.
  if (url.hostname === "localhost") url.hostname = "127.0.0.1";
  return createHash("sha256").update(JSON.stringify([url.href, modelId])).digest("hex");
}

const SLOT_STATUS_KEY = "llama-slots";
const DEFAULT_STATUS = {
  pinned: "llama slot",
  unavailable: "llama slots: unavailable; unpinned",
  explicitServer: "llama slots: explicit server selection; unpinned",
  allBusy: "llama slots: all busy or leased; unpinned",
  explicitUnavailable: "llama slots: explicit slot unavailable; request unchanged",
  failed: "llama slots: discovery or coordination failed; request unchanged",
};

function formatSlotReport(
  modelId: string | undefined,
  slots: SlotSnapshot[],
  owners: ReturnType<SlotLeases["list"]>,
  sessionId: string,
): string {
  const lines = slots.map((slot, index) => {
    const owner = owners.find((entry) => entry.slotId === slot.id);
    let lease = "no local lease";
    if (owner) {
      const session = owner.sessionId === sessionId && owner.pid === process.pid ? "this session" : owner.sessionId;
      lease = `${session} (PID ${owner.pid})`;
    }
    const last = index === slots.length - 1;
    const indent = last ? "   " : "│  ";
    return [
      `${last ? "└─" : "├─"} Slot ${slot.id}: ${slot.busy ? "busy" : "idle"}`,
      `${indent}├─ context ${slot.context ?? "?"}; prompt ${slot.prompt ?? "?"}; processed ${slot.processed ?? "?"}; cached ${slot.cached ?? "?"}`,
      `${indent}└─ lease: ${lease}`,
    ].join("\n");
  });
  return [
    String(modelId),
    ...lines,
    "Snapshot only. Counters are not total KV memory usage; local leases do not identify external clients.",
  ].join("\n");
}

export function registerSlotPinning(
  pi: ExtensionAPI,
  { leases = new SlotLeases(), readPropsForRequest = fetchLoadedModelProps }: {
    leases?: SlotLeases;
    readPropsForRequest?: typeof fetchLoadedModelProps;
  } = {},
) {
  const status = { ...DEFAULT_STATUS };
  let showSlotStatus = true;
  let epoch = 0;
  let activeModel: string | undefined;
  let pending: AbortController | undefined;
  let pinnedThisRun = false;
  let releaseOnSettle = false;
  let lastWarning: string | undefined;
  let enabled = true;
  let currentCtx: ExtensionContext | undefined;

  pi.on("session_start", (_event, ctx) => {
    currentCtx = ctx;
    const settings = pi.getSettings?.() as { piLlamaReasoning?: unknown } | undefined;
    const config = settings?.piLlamaReasoning;
    const slotStatus = isRecord(config) ? config.slotStatus : undefined;
    const overrides = isRecord(slotStatus) ? slotStatus : undefined;
    showSlotStatus = slotStatus !== false;
    if (!showSlotStatus) ctx.ui.setStatus(SLOT_STATUS_KEY, undefined);
    for (const key of Object.keys(DEFAULT_STATUS) as (keyof typeof DEFAULT_STATUS)[]) {
      const value = overrides?.[key];
      status[key] = typeof value === "string" ? value : DEFAULT_STATUS[key];
    }
  });

  const unsubscribeControl = pi.events.on("pi-llama-reasoning:set-slot-management", (data) => {
    if (!isRecord(data)) return;
    const reply = (ok: boolean, reason?: string) => {
      if (typeof data.reply === "function") data.reply({ ok, enabled, ...(reason ? { reason } : {}) });
      else if (!ok) currentCtx?.ui.notify(`llama slot management unchanged: ${reason}`, "warning");
    };
    if (typeof data.enabled !== "boolean") return reply(false, "invalid-request");
    if (data.enabled === enabled) return reply(true);
    // Do not relinquish a slot between payload preparation and the request reaching the server.
    if (pending || (currentCtx && !currentCtx.isIdle())) return reply(false, "busy");
    if (!data.enabled) {
      try {
        leases.release();
      } catch {
        return reply(false, "cleanup-failed");
      }
    }
    enabled = data.enabled;
    lastWarning = undefined;
    currentCtx?.ui.setStatus(SLOT_STATUS_KEY, undefined);
    reply(true);
  });

  function setStatus(ctx: ExtensionContext, message: string, warning = false) {
    if (showSlotStatus) ctx.ui.setStatus(SLOT_STATUS_KEY, message);
    if (warning && lastWarning !== message) ctx.ui.notify(message, "warning");
    lastWarning = warning ? message : undefined;
  }

  function invalidateDiscovery(ctx: ExtensionContext) {
    epoch++;
    pending?.abort();
    pending = undefined;
    ctx.ui.setStatus(SLOT_STATUS_KEY, undefined);
    lastWarning = undefined;
  }

  function release(ctx: ExtensionContext) {
    try {
      leases.release();
    } catch {
      ctx.ui.notify("llama slot lease cleanup failed; an old assignment may remain until this process exits.", "warning");
    }
  }

  pi.on("model_select", (_event, ctx) => {
    const key = modelKey(ctx);
    if (activeModel === key) return;
    activeModel = key;
    invalidateDiscovery(ctx);
    // Later payload hooks can still be holding the pin before the provider dispatches it.
    if (pinnedThisRun) releaseOnSettle = true;
    else release(ctx);
  });
  pi.on("agent_settled", (_event, ctx) => {
    // Unlike agent_end, this follows retries and continuations, including aborted runs.
    pinnedThisRun = false;
    if (!releaseOnSettle) return;
    releaseOnSettle = false;
    release(ctx);
  });
  pi.on("session_shutdown", (_event, ctx) => {
    unsubscribeControl();
    invalidateDiscovery(ctx);
    release(ctx);
    try {
      leases.close();
    } catch {
      ctx.ui.notify("llama slot lease close failed; an old assignment may remain until this process exits.", "warning");
    }
  });

  async function inspectSlots(ctx: ExtensionContext, signal: AbortSignal, readProps = fetchLoadedModelProps) {
    const model = ctx.model;
    if (!model || !isLlamaChat(ctx)) return undefined;
    const connection = await resolveConnection(ctx, signal);
    if (!connection || signal.aborted) return undefined;
    const slots = await fetchLoadedModelSlots(connection.baseUrl, model.id, connection.headers, signal, readProps);
    if (!slots) return undefined;
    return { slots, scope: scopeOf(connection.baseUrl, model.id) };
  }

  pi.on("before_provider_request", async (event, ctx) => {
    // A continuation after model_select must not replace the old run's lease before settlement.
    if (!enabled || releaseOnSettle || !isLlamaChat(ctx) || !isRecord(event.payload) || event.payload.model !== ctx.model?.id ||
        !Array.isArray(event.payload.messages)) return;
    activeModel = modelKey(ctx);
    const currentEpoch = epoch;
    const controller = new AbortController();
    pending = controller;
    const signals = [controller.signal, AbortSignal.timeout(DISCOVERY_TIMEOUT_MS)];
    if (ctx.signal) signals.push(ctx.signal);
    const signal = AbortSignal.any(signals);
    try {
      const inspected = await inspectSlots(ctx, signal, readPropsForRequest);
      if (signal.aborted || currentEpoch !== epoch || activeModel !== modelKey(ctx)) return;
      if (!inspected) {
        leases.release();
        setStatus(ctx, status.unavailable, true);
        return;
      }
      const explicit = event.payload.id_slot;
      if (explicit !== undefined && (!Number.isSafeInteger(explicit) || (explicit as number) < 0)) {
        leases.release();
        setStatus(ctx, status.explicitServer, true);
        return;
      }
      const { slots, scope } = inspected;
      // Match llama.cpp's modulo mapping for ownership without rewriting the user's explicit ID.
      const requestedSlot = explicit === undefined ? undefined : (explicit as number) % slots.length;
      const slot = leases.acquire(scope, ctx.sessionManager.getSessionId(), slots.map((s) => s.id),
        slots.filter((s) => s.busy).map((s) => s.id), requestedSlot);
      if (slot === undefined) {
        setStatus(ctx, explicit === undefined ? status.allBusy : status.explicitUnavailable, true);
        return;
      }
      pinnedThisRun = true;
      setStatus(ctx, `${status.pinned}: ${slot}${event.payload.cache_prompt === false ? " (cache disabled)" : ""}`);
      return {
        ...event.payload,
        id_slot: explicit === undefined ? slot : explicit,
        cache_prompt: event.payload.cache_prompt === undefined ? true : event.payload.cache_prompt,
      };
    } catch {
      if (!controller.signal.aborted && !ctx.signal?.aborted && currentEpoch === epoch) {
        setStatus(ctx, status.failed, true);
      }
    } finally {
      if (pending === controller) pending = undefined;
    }
  });

  pi.registerCommand("slots", {
    description: "Inspect llama.cpp slots and local Pi session leases (read-only)",
    handler: async (_args, ctx) => {
      if (!isLlamaChat(ctx)) {
        ctx.ui.notify("Select a built-in llama.cpp chat model first.", "info");
        return;
      }
      const key = modelKey(ctx);
      try {
        const inspected = await inspectSlots(ctx, AbortSignal.timeout(DISCOVERY_TIMEOUT_MS));
        if (key !== modelKey(ctx)) return;
        if (!inspected) {
          ctx.ui.notify("Slot inspection unavailable for this loaded model. No server settings changed.", "warning");
          return;
        }
        const owners = leases.list(inspected.scope);
        const report = formatSlotReport(ctx.model?.id, inspected.slots, owners, ctx.sessionManager.getSessionId());
        ctx.ui.notify(report, "info");
      } catch {
        ctx.ui.notify("Slot inspection failed; server or local lease data unavailable.", "warning");
      }
    },
  });
}
