import { isDeepStrictEqual } from "node:util";
import type { ExtensionContext, ModelSelectEvent } from "@earendil-works/pi-coding-agent";
import { DISCOVERY_TIMEOUT_MS } from "./discovery.ts";

/** Whether the model is the built-in provider's catalog entry, without user configuration of its own. */
export function isNativeCatalogModel(ctx: ExtensionContext, model: ModelSelectEvent["model"]): boolean {
  // Any models.json entry for the provider makes Pi return a new copy of every model on each
  // lookup, so compare contents. A model's own override adds keys, even when values match.
  const native = ctx.modelRegistry.getRegisteredNativeProvider(model.provider)?.getModels()
    .find((entry) => entry.id === model.id);
  return !!native && isDeepStrictEqual(model, native) &&
    isDeepStrictEqual(ctx.modelRegistry.find(model.provider, model.id), native);
}

/** Refreshes the llama.cpp catalog through Pi, one at a time and only while the extension is alive. */
export function createCatalogRefresher(lifetime: AbortSignal) {
  let refreshing = false;
  return async function refreshLlamaCatalog(ctx: ExtensionContext, retryMissingModelId?: string): Promise<boolean> {
    if (refreshing || lifetime.aborted) return false;
    refreshing = true;
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(DISCOVERY_TIMEOUT_MS)]);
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
      refreshing = false;
    }
    if (!lifetime.aborted) ctx.ui.notify("Could not refresh the llama.cpp model catalog.", "warning");
    return false;
  };
}
