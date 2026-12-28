import { isDeepStrictEqual } from "node:util";
import { clampThinkingLevel } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI, ExtensionContext, ModelSelectEvent } from "@earendil-works/pi-coding-agent";
import * as discovery from "./lib/discovery.ts";
import * as reasoning from "./lib/reasoning.ts";
import { resolveConnection } from "./lib/connection.ts";
import { registerSlotPinning } from "./lib/slots.ts";

// Optional discovery should not hold up startup or prompting for Pi's full request timeout.
const DISCOVERY_TIMEOUT_MS = 3000;
const UNSUPPORTED_RETRY_MS = 5000;

type Model = ModelSelectEvent["model"];
type EffortSource = "stock" | "extension-discovered" | "pi-native";
type ReloadSource = { model: Model; snapshot: Model; effortSource: EffortSource };

// Pi reloads the module but keeps the session manager and active model. Hand off
// only to the same in-process session; no marker on the model or in its transcript.
const reloadKey = Symbol.for("pi-llama-reasoning:reload-source:v2");
const globals = globalThis as typeof globalThis & {
  [reloadKey]?: WeakMap<ExtensionContext["sessionManager"], ReloadSource>;
};
const reloadSources = globals[reloadKey] ??= new WeakMap();

function isUnchanged(model: Model | undefined, source: ReloadSource) {
  return model === source.model && isDeepStrictEqual(model, source.snapshot);
}

function connectionKey(baseUrl: string, modelId: string, headers: HeadersInit) {
  return JSON.stringify([baseUrl, modelId, [...new Headers(headers)]]);
}

function thinkingLevelAfterDiscovery(pi: ExtensionAPI, model: ModelSelectEvent["model"]) {
  const current = pi.getThinkingLevel();
  const settings = pi.getSettings();
  const preferred = settings.modelThinkingLevels?.[`${model.provider}/${model.id}`] ?? settings.defaultThinkingLevel;
  // Pi clamps the preference before discovery; a different effective level takes precedence.
  return preferred && current === clampThinkingLevel(model, preferred) ? preferred : current;
}

export default function (pi: ExtensionAPI) {
  let slotProps: { key: string; value: unknown; expires: number } | undefined;
  let unsupported: { model: ModelSelectEvent["model"]; retryAfter: number } | undefined;
  registerSlotPinning(pi, {
    readPropsForRequest(baseUrl, modelId, headers, signal) {
      // Reusing /props saves a request, but the shared router can unload the model in between.
      const snapshot = slotProps;
      slotProps = undefined;
      const prior = snapshot && snapshot.expires > Date.now() && snapshot.key === connectionKey(baseUrl, modelId, headers)
        ? snapshot.value
        : undefined;
      return discovery.fetchLoadedModelProps(baseUrl, modelId, headers, signal, prior);
    },
  });
  const warnedModelIds = new Set<string>();
  let pendingDiscovery: AbortController | undefined;
  const lifetime = new AbortController();
  let refreshingCatalog = false;
  let ownedModel: ReloadSource | undefined;
  const applyingModels = new WeakSet<Model>();

  function isNativeCatalogModel(ctx: ExtensionContext, model: ModelSelectEvent["model"]) {
    // Any models.json entry for the provider makes Pi return a new copy of every model on each
    // lookup, so compare contents. A model's own override adds keys, even when values match.
    const native = ctx.modelRegistry.getRegisteredNativeProvider(model.provider)?.getModels()
      .find((entry) => entry.id === model.id);
    return !!native && isDeepStrictEqual(model, native) &&
      isDeepStrictEqual(ctx.modelRegistry.find(model.provider, model.id), native);
  }

  async function refreshLlamaCatalog(ctx: ExtensionContext, retryMissingModelId?: string) {
    if (refreshingCatalog || lifetime.signal.aborted) return false;
    refreshingCatalog = true;
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(DISCOVERY_TIMEOUT_MS)]);
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = await ctx.modelRegistry.refresh({ providers: ["llama.cpp"], signal });
        if (signal.aborted || result.aborted || result.errors.has("llama.cpp")) break;
        // Pi's registration-time refresh can supersede ours and leave the catalog temporarily empty.
        if (attempt === 1 || !retryMissingModelId || ctx.modelRegistry.find("llama.cpp", retryMissingModelId)) return true;
      }
    } catch {
      // Catalog refresh is optional; a router failure must not block reasoning discovery.
    } finally {
      refreshingCatalog = false;
    }
    if (!lifetime.signal.aborted) ctx.ui.notify("Could not refresh the llama.cpp model catalog.", "warning");
    return false;
  }

  async function applyModel(ctx: ExtensionContext, model: Model, level: ReturnType<ExtensionAPI["getThinkingLevel"]>) {
    // Don't handle the model_select caused by our own replacement.
    applyingModels.add(model);
    try {
      if (!await pi.setModel(model) || lifetime.signal.aborted || ctx.model !== model) return false;
      pi.setThinkingLevel(level);
      return true;
    } finally {
      applyingModels.delete(model);
    }
  }

  function canApplyReload(ctx: ExtensionContext, source: ReloadSource, candidate: Model) {
    return !lifetime.signal.aborted && isUnchanged(ctx.model, source) &&
      !ctx.modelRegistry.getError() && isNativeCatalogModel(ctx, candidate);
  }

  async function refreshReasoningEfforts(
    ctx: ExtensionContext, beforePrompt = false, reload?: { source: ReloadSource; candidate: Model },
  ) {
    if (lifetime.signal.aborted) return;
    pendingDiscovery?.abort();
    slotProps = undefined;
    const active = ctx.model;
    const model = reload?.candidate ?? active;
    if (!model || model.provider !== "llama.cpp") return;
    const nativeCatalog = isNativeCatalogModel(ctx, model) === true;

    const applyEffortModel = async (next: Model, effortSource: Exclude<EffortSource, "stock">) => {
      if (next === active || (reload && !canApplyReload(ctx, reload.source, reload.candidate))) return;
      const level = reload ? pi.getThinkingLevel() : thinkingLevelAfterDiscovery(pi, model);
      const provenance = isNativeCatalogModel(ctx, model)
        ? { model: next, snapshot: structuredClone(next), effortSource }
        : undefined;
      if (await applyModel(ctx, next, level)) ownedModel = provenance;
    };

    // Pi 1.10+ already discovered these efforts. Keep its map and kwargs, and only add the budget.
    // Overrides that leave that stock map alone need it too; explicit budget settings still win.
    if (reasoning.hasNativeEfforts(model)) {
      await applyEffortModel(reasoning.withThinkingBudget(model), "pi-native");
      return;
    }
    if (reload?.source.effortSource === "pi-native") return; // A refreshed fallback map must not replace Pi's native map.
    // Pi copies models with overrides, even when reasoning: false matches the catalog value.
    if ((!model.reasoning && !nativeCatalog) || !reasoning.isAutomaticCandidate(model, true)) return;
    if (beforePrompt && unsupported?.model === model && unsupported.retryAfter > Date.now()) return;

    const controller = new AbortController();
    pendingDiscovery = controller;
    const signals = [controller.signal, AbortSignal.timeout(DISCOVERY_TIMEOUT_MS)];
    if (ctx.signal) signals.push(ctx.signal);
    const signal = AbortSignal.any(signals);

    try {
      const connection = await resolveConnection(ctx, signal);
      if (!connection || signal.aborted) return;
      const props = await discovery.fetchLoadedModelProps(connection.baseUrl, model.id, connection.headers, signal);
      if (signal.aborted || ctx.model !== active || props === undefined) return;
      if (reload && !canApplyReload(ctx, reload.source, model)) return;
      if (beforePrompt) {
        slotProps = {
          key: connectionKey(connection.baseUrl, model.id, connection.headers),
          value: props,
          expires: Date.now() + DISCOVERY_TIMEOUT_MS,
        };
      }
      const enhancedModel = reasoning.withReasoningEfforts(model, props, true);
      if (!enhancedModel) {
        // Back off for loaded models with no usable capabilities, not presets waiting to load.
        unsupported = { model, retryAfter: Date.now() + UNSUPPORTED_RETRY_MS };
        return;
      }

      await applyEffortModel(enhancedModel, "extension-discovered");
    } catch {
      if (!controller.signal.aborted && !ctx.signal?.aborted && !warnedModelIds.has(model.id)) {
        warnedModelIds.add(model.id);
        ctx.ui.notify("llama.cpp reasoning discovery failed; keeping Pi's existing settings.", "warning");
      }
    } finally {
      if (pendingDiscovery === controller) pendingDiscovery = undefined;
    }
  }

  async function refreshSelectedModel(ctx: ExtensionContext, model: ModelSelectEvent["model"]) {
    if (model.provider !== "llama.cpp" || ctx.model !== model || !isNativeCatalogModel(ctx, model)) return;
    if (!(await refreshLlamaCatalog(ctx)) || ctx.model !== model) return;
    const refreshed = ctx.modelRegistry.find(model.provider, model.id);
    if (!refreshed || refreshed === model || ctx.modelRegistry.getError() || !isNativeCatalogModel(ctx, refreshed)) return;

    if (await applyModel(ctx, refreshed, pi.getThinkingLevel())) return refreshed;
  }

  pi.on("session_start", async (event, ctx) => {
    if (event.reason !== "reload") {
      await refreshReasoningEfforts(ctx);
      return;
    }
    const source = reloadSources.get(ctx.sessionManager);
    reloadSources.delete(ctx.sessionManager);
    if (source && source.effortSource !== "stock" && isUnchanged(ctx.model, source)) ownedModel = source;
    const offline = process.env.PI_OFFLINE !== undefined;
    if (!ctx.modelRegistry.getRegisteredNativeProvider("llama.cpp") ||
        !await refreshLlamaCatalog(ctx, offline ? undefined : source?.snapshot.id)) return;
    // Pi can return a cached catalog in offline mode; don't apply it or probe for efforts.
    if (!source || offline) return;
    const refreshed = ctx.modelRegistry.find("llama.cpp", source.snapshot.id);
    if (!refreshed || refreshed.api !== source.snapshot.api || refreshed.baseUrl !== source.snapshot.baseUrl ||
        !canApplyReload(ctx, source, refreshed)) return;

    // Resolve the final effort map before replacing the model so Pi can't clamp
    // the selected level to a fallback map. Only an already-stock model can fall back.
    await refreshReasoningEfforts(ctx, false, { source, candidate: refreshed });
    if (source.effortSource === "stock" && refreshed !== source.model && canApplyReload(ctx, source, refreshed)) {
      await applyModel(ctx, refreshed, pi.getThinkingLevel());
    }
  });

  pi.on("model_select", async (event, ctx) => {
    if (lifetime.signal.aborted || (event.model && applyingModels.has(event.model))) return;
    pendingDiscovery?.abort();
    slotProps = undefined;
    unsupported = undefined;
    const refreshed = event.source === "set" ? await refreshSelectedModel(ctx, event.model) : undefined;
    if (!lifetime.signal.aborted && (!event.model || ctx.model === (refreshed ?? event.model))) {
      await refreshReasoningEfforts(ctx);
    }
  });
  // /llama or another extension may replace the active model with a fresh catalog entry.
  pi.on("before_agent_start", async (_event, ctx) => refreshReasoningEfforts(ctx, true));
  pi.on("session_shutdown", (event, ctx) => {
    lifetime.abort();
    slotProps = undefined;
    unsupported = undefined;
    pendingDiscovery?.abort();
    pendingDiscovery = undefined;
    if (event.reason !== "reload") return;
    reloadSources.delete(ctx.sessionManager);
    const model = ctx.model;
    if (!model || model.provider !== "llama.cpp" || ctx.modelRegistry.getError()) return;
    if (ownedModel && isUnchanged(model, ownedModel)) {
      reloadSources.set(ctx.sessionManager, ownedModel);
    } else if (isNativeCatalogModel(ctx, model)) {
      const effortSource = reasoning.hasNativeEfforts(model) ? "pi-native" : "stock";
      reloadSources.set(ctx.sessionManager, { model, snapshot: structuredClone(model), effortSource });
    }
  });
}
