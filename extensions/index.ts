import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as discovery from "./lib/discovery.ts";
import * as reasoning from "./lib/reasoning.ts";
import { resolveConnection } from "./lib/connection.ts";
import { registerSlotPinning } from "./lib/slots.ts";
import { SlotLeases } from "./lib/slot-leases.ts";

// Optional discovery should not hold up startup or prompting for Pi's full request timeout.
const DISCOVERY_TIMEOUT_MS = 3000;

export default function (pi: ExtensionAPI) {
  let statusConfig: Record<string, string> = {};
  pi.on("session_start", () => {
    try {
      const settings = pi.getSettings() as { piLlamaReasoning?: { slotStatus?: unknown } };
      if (typeof settings.piLlamaReasoning?.slotStatus === "object" && settings.piLlamaReasoning.slotStatus !== null) {
        statusConfig = settings.piLlamaReasoning.slotStatus as Record<string, string>;
      }
    } catch {
      // getSettings may not be available during extension loading
    }
  });
  registerSlotPinning(pi, new SlotLeases(), statusConfig);
  const warnedModelIds = new Set<string>();
  let pendingDiscovery: AbortController | undefined;

  async function refreshReasoningEfforts(ctx: ExtensionContext) {
    pendingDiscovery?.abort();
    const model = ctx.model;
    if (!model || !reasoning.isAutomaticCandidate(model, true)) return;
    if (!model.reasoning) {
      // Pi copies models with overrides, even when reasoning: false matches the catalog value.
      const nativeModels = ctx.modelRegistry.getRegisteredNativeProvider(model.provider)?.getModels();
      if (!nativeModels?.includes(model) || ctx.modelRegistry.find(model.provider, model.id) !== model) return;
    }

    const controller = new AbortController();
    pendingDiscovery = controller;
    const signals = [controller.signal, AbortSignal.timeout(DISCOVERY_TIMEOUT_MS)];
    if (ctx.signal) signals.push(ctx.signal);
    const signal = AbortSignal.any(signals);

    try {
      const connection = await resolveConnection(ctx, signal);
      if (!connection || signal.aborted) return;
      const props = await discovery.fetchLoadedModelProps(connection.baseUrl, model.id, connection.headers, signal);
      if (signal.aborted || ctx.model !== model) return;
      const enhancedModel = reasoning.withReasoningEfforts(model, props, true);
      if (!enhancedModel) return;

      const thinkingLevel = pi.getThinkingLevel();
      if (await pi.setModel(enhancedModel)) pi.setThinkingLevel(thinkingLevel);
    } catch {
      if (!controller.signal.aborted && !ctx.signal?.aborted && !warnedModelIds.has(model.id)) {
        warnedModelIds.add(model.id);
        ctx.ui.notify("llama.cpp reasoning discovery failed; keeping Pi's existing settings.", "warning");
      }
    } finally {
      if (pendingDiscovery === controller) pendingDiscovery = undefined;
    }
  }

  pi.on("session_start", async (_event, ctx) => refreshReasoningEfforts(ctx));
  pi.on("model_select", async (_event, ctx) => refreshReasoningEfforts(ctx));
  // /llama or another extension may replace the active model with a fresh catalog entry.
  pi.on("before_agent_start", async (_event, ctx) => refreshReasoningEfforts(ctx));
  pi.on("session_shutdown", () => {
    pendingDiscovery?.abort();
    pendingDiscovery = undefined;
  });
}
