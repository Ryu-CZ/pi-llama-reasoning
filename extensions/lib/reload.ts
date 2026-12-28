import { isDeepStrictEqual } from "node:util";
import type { ExtensionContext, ModelSelectEvent } from "@earendil-works/pi-coding-agent";
import { isNativeCatalogModel } from "./catalog.ts";
import { hasNativeEfforts } from "./reasoning.ts";

type Model = ModelSelectEvent["model"];
export type EffortSource = "stock" | "extension-discovered" | "pi-native";
export type ReloadSource = { model: Model; snapshot: Model; effortSource: EffortSource };

// Pi reloads the module but keeps the session manager and active model. Hand off
// only to the same in-process session; no marker on the model or in its transcript.
const reloadKey = Symbol.for("pi-llama-reasoning:reload-source:v2");
const globals = globalThis as typeof globalThis & {
  [reloadKey]?: WeakMap<ExtensionContext["sessionManager"], ReloadSource>;
};
const reloadSources = globals[reloadKey] ??= new WeakMap();

export function reloadSource(model: Model, effortSource: EffortSource): ReloadSource {
  return { model, snapshot: structuredClone(model), effortSource };
}

export function isUnchanged(model: Model | undefined, source: ReloadSource): boolean {
  return model === source.model && isDeepStrictEqual(model, source.snapshot);
}

/** Before a reload, remember the active model if it is safe to replace afterwards. */
export function saveReloadSource(ctx: ExtensionContext, owned: ReloadSource | undefined): void {
  reloadSources.delete(ctx.sessionManager);
  const model = ctx.model;
  if (!model || model.provider !== "llama.cpp" || ctx.modelRegistry.getError()) return;
  if (owned && isUnchanged(model, owned)) {
    reloadSources.set(ctx.sessionManager, owned);
  } else if (isNativeCatalogModel(ctx, model)) {
    reloadSources.set(ctx.sessionManager, reloadSource(model, hasNativeEfforts(model) ? "pi-native" : "stock"));
  }
}

/** The handoff is one-shot: reading it removes it. */
export function takeReloadSource(ctx: ExtensionContext): ReloadSource | undefined {
  const source = reloadSources.get(ctx.sessionManager);
  reloadSources.delete(ctx.sessionManager);
  return source;
}
