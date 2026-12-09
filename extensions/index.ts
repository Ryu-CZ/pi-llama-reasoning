import { clampThinkingLevel } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI, ExtensionContext, ModelSelectEvent } from "@earendil-works/pi-coding-agent";
import * as discovery from "./lib/discovery.ts";
import * as reasoning from "./lib/reasoning.ts";
import { resolveConnection } from "./lib/connection.ts";
import { registerSlotPinning } from "./lib/slots.ts";

// Optional discovery should not hold up startup or prompting for Pi's full request timeout.
const DISCOVERY_TIMEOUT_MS = 3000;
const UNSUPPORTED_RETRY_MS = 5000;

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
  const applyingCatalogModels = new WeakSet<ModelSelectEvent["model"]>();

  function isNativeCatalogModel(ctx: ExtensionContext, model: ModelSelectEvent["model"]) {
    const nativeModels = ctx.modelRegistry.getRegisteredNativeProvider(model.provider)?.getModels();
    return nativeModels?.includes(model) && ctx.modelRegistry.find(model.provider, model.id) === model;
  }

  async function refreshLlamaCatalog(ctx: ExtensionContext) {
    try {
      const result = await ctx.modelRegistry.refresh({
        providers: ["llama.cpp"],
        signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
      });
      if (!result.aborted && !result.errors.has("llama.cpp")) return true;
    } catch {
      // Catalog refresh is optional; a router failure must not block reasoning discovery.
    }
    ctx.ui.notify("Could not refresh the llama.cpp model catalog.", "warning");
    return false;
  }

  async function refreshReasoningEfforts(ctx: ExtensionContext, beforePrompt = false) {
    pendingDiscovery?.abort();
    slotProps = undefined;
    const model = ctx.model;
    if (!model || !reasoning.isAutomaticCandidate(model, true)) return;
    if (beforePrompt && unsupported?.model === model && unsupported.retryAfter > Date.now()) return;
    // Pi copies models with overrides, even when reasoning: false matches the catalog value.
    if (!model.reasoning && !isNativeCatalogModel(ctx, model)) return;

    const controller = new AbortController();
    pendingDiscovery = controller;
    const signals = [controller.signal, AbortSignal.timeout(DISCOVERY_TIMEOUT_MS)];
    if (ctx.signal) signals.push(ctx.signal);
    const signal = AbortSignal.any(signals);

    try {
      const connection = await resolveConnection(ctx, signal);
      if (!connection || signal.aborted) return;
      const props = await discovery.fetchLoadedModelProps(connection.baseUrl, model.id, connection.headers, signal);
      if (signal.aborted || ctx.model !== model || props === undefined) return;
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

      const level = thinkingLevelAfterDiscovery(pi, model);
      if (await pi.setModel(enhancedModel) && ctx.model === enhancedModel) pi.setThinkingLevel(level);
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
    if (!refreshed || refreshed === model) return;

    // setModel emits model_select; let this handler finish before discovering reasoning on the replacement.
    applyingCatalogModels.add(refreshed);
    try {
      const thinkingLevel = pi.getThinkingLevel();
      if (await pi.setModel(refreshed)) pi.setThinkingLevel(thinkingLevel);
    } finally {
      applyingCatalogModels.delete(refreshed);
    }
  }

  pi.on("session_start", async (event, ctx) => {
    if (event.reason === "reload" && ctx.modelRegistry.getRegisteredNativeProvider("llama.cpp")) {
      await refreshLlamaCatalog(ctx);
    }
    await refreshReasoningEfforts(ctx);
  });

  pi.on("model_select", async (event, ctx) => {
    if (event.model && applyingCatalogModels.has(event.model)) return;
    slotProps = undefined;
    unsupported = undefined;
    if (event.source === "set") await refreshSelectedModel(ctx, event.model);
    await refreshReasoningEfforts(ctx);
  });
  // /llama or another extension may replace the active model with a fresh catalog entry.
  pi.on("before_agent_start", async (_event, ctx) => refreshReasoningEfforts(ctx, true));
  pi.on("session_shutdown", () => {
    slotProps = undefined;
    unsupported = undefined;
    pendingDiscovery?.abort();
    pendingDiscovery = undefined;
  });
}
