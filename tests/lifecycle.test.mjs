import assert from "node:assert/strict";
import test from "node:test";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import extension from "../extensions/index.ts";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/compat";
import { model, props } from "./helpers/model.mjs";

function fixture(original = model()) {
  const handlers = new Map();
  const notifications = [];
  const replacements = [];
  let level = "medium";
  const ctx = {
    model: original,
    ui: { notify: (...args) => notifications.push(args), setStatus() {} },
    modelRegistry: {
      getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test", headers: { "X-Test": "yes", removed: null } }),
      getRegisteredNativeProvider: () => ({ getModels: () => [original] }),
      find: () => original,
      getError: () => undefined,
    },
  };
  const pi = {
    events: createEventBus(),
    on: (event, handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    registerCommand() {},
    getThinkingLevel: () => level,
    setThinkingLevel: (value) => { level = value; },
    getSettings: () => ({}),
    setModel: async (next) => {
      replacements.push(next);
      ctx.model = next;
      level = "off";
      return true;
    },
  };
  extension(pi);
  return {
    ctx, notifications, replacements, events: pi.events,
    get level() { return level; },
    emit: async (name, event = {}) => { for (const handler of handlers.get(name) ?? []) await handler(event, ctx); },
  };
}

function mockRouter(t, getProps = () => props) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push({ url: String(url), init });
    return Response.json(String(url).endsWith("/models")
      ? { data: [{ id: "qwen", status: { value: "loaded" } }] }
      : await getProps(init.signal));
  });
  return calls;
}

test("enhances the active model once, retaining its selected level and auth headers", async (t) => {
  const calls = mockRouter(t);
  const f = fixture();
  const original = f.ctx.model;
  await f.emit("session_start");
  assert.deepEqual(getSupportedThinkingLevels(f.ctx.model), ["off", "low", "medium", "xhigh"]);
  assert.equal(f.level, "medium");
  assert.equal(f.replacements.length, 1);
  assert.equal(original.compat.thinkingFormat, "qwen-chat-template");
  assert.equal(calls[0].init.headers.get("authorization"), "Bearer test");
  assert.equal(calls[0].init.headers.get("x-test"), "yes");
  assert.equal(calls[0].init.headers.has("removed"), false);
  await f.emit("before_agent_start");
  await f.emit("model_select");
  assert.equal(calls.length, 2);
  assert.equal(f.replacements.length, 1);
  assert.deepEqual(f.notifications, []);
});

test("disabling slot management leaves reasoning discovery enabled", async (t) => {
  mockRouter(t);
  const f = fixture();
  let result;
  f.events.emit("pi-llama-reasoning:set-slot-management", {
    enabled: false, reply: (value) => { result = value; },
  });
  assert.deepEqual(result, { ok: true, enabled: false });
  await f.emit("session_start");
  assert.deepEqual(getSupportedThinkingLevels(f.ctx.model), ["off", "low", "medium", "xhigh"]);
  assert.equal(f.replacements.length, 1);
});

test("respects explicit authorization header overrides, including removal", async (t) => {
  const calls = mockRouter(t);
  for (const value of ["Custom credential", null]) {
    const f = fixture();
    f.ctx.modelRegistry.getApiKeyAndHeaders = async () => ({
      ok: true, apiKey: "unused", headers: { Authorization: value },
    });
    await f.emit("session_start");
    assert.equal(calls.at(-1).init.headers.get("authorization"), value);
  }
});

test("reapplies after /llama supplies a fresh model object", async (t) => {
  const calls = mockRouter(t);
  const f = fixture();
  await f.emit("session_start");
  f.ctx.model = model();
  await f.emit("before_agent_start");
  assert.equal(f.replacements.length, 2);
  assert.equal(calls.length, 4);
});

test("leaves other providers and explicit reasoning overrides alone, without network requests", async (t) => {
  const calls = mockRouter(t);
  for (const original of [model({ provider: "openai" }), model({ thinkingLevelMap: { low: "low" } }), undefined]) {
    const f = fixture(original);
    if (!original) f.ctx.model = undefined;
    await f.emit("session_start");
    assert.equal(f.replacements.length, 0);
  }
  assert.equal(calls.length, 0);
});

test("a model switch during discovery discards the stale result", async (t) => {
  let release;
  const waiting = new Promise((resolve) => { release = resolve; });
  let entered;
  const ready = new Promise((resolve) => { entered = resolve; });
  mockRouter(t, async () => { entered(); await waiting; return props; });
  const f = fixture();
  const pending = f.emit("session_start");
  await ready;
  f.ctx.model = model({ id: "other", provider: "openai" });
  release();
  await pending;
  assert.equal(f.replacements.length, 0);
});

test("a model switch during catalog refresh keeps the newer selection without re-entering refresh", async (t) => {
  const calls = mockRouter(t);
  const f = fixture();
  const original = f.ctx.model;
  const refreshed = model({ contextWindow: 65536 });
  const other = model({ id: "other", thinkingLevelMap: { low: "low" } });
  let refreshes = 0;
  let finishRefresh;
  let enteredRefresh;
  const entered = new Promise((resolve) => { enteredRefresh = resolve; });
  let catalogModel = original;
  Object.assign(f.ctx.modelRegistry, {
    getRegisteredNativeProvider: () => ({ getModels: () => [catalogModel, other] }),
    find: (_provider, id) => id === other.id ? other : catalogModel,
    refresh: () => ++refreshes === 1
      ? new Promise((resolve) => { finishRefresh = resolve; enteredRefresh(); })
      : Promise.resolve({ aborted: false, errors: new Map() }),
  });

  const pending = f.emit("model_select", { source: "set", model: original });
  await entered;
  f.ctx.model = other;
  await f.emit("model_select", { source: "set", model: other });
  catalogModel = refreshed;
  finishRefresh({ aborted: false, errors: new Map() });
  await pending;
  assert.equal(refreshes, 1);
  assert.equal(f.ctx.model, other);
  assert.deepEqual(f.replacements, []);
  assert.deepEqual(calls, []);
});

test("reload retries a missing catalog model once without replacing the active model", async (t) => {
  const calls = mockRouter(t);
  const previous = fixture();
  const original = previous.ctx.model;
  const sessionManager = {};
  previous.ctx.sessionManager = sessionManager;
  await previous.emit("session_shutdown", { reason: "reload" });

  const reloaded = fixture(original);
  reloaded.ctx.sessionManager = sessionManager;
  let refreshes = 0;
  Object.assign(reloaded.ctx.modelRegistry, {
    getRegisteredNativeProvider: () => ({ getModels: () => [] }),
    find: () => undefined,
    refresh: async () => {
      refreshes++;
      return { aborted: false, errors: new Map() };
    },
  });
  const selectedLevel = reloaded.level;

  await reloaded.emit("session_start", { reason: "reload" });

  assert.equal(refreshes, 2);
  assert.equal(reloaded.ctx.model, original);
  assert.equal(reloaded.level, selectedLevel);
  assert.deepEqual(reloaded.replacements, []);
  assert.deepEqual(calls, []);
});

test("catalog refresh failures warn without blocking reasoning discovery", async (t) => {
  for (const [name, refresh] of [
    ["aborted", async () => ({ aborted: true, errors: new Map() })],
    ["provider error", async () => ({ aborted: false, errors: new Map([["llama.cpp", "private router details"]]) })],
    ["rejected", async () => { throw new Error("private router details"); }],
  ]) {
    await t.test(name, async (t) => {
      const calls = mockRouter(t);
      const f = fixture();
      const original = f.ctx.model;
      const refreshed = model({ contextWindow: 65536 });
      let catalogModel = original;
      Object.assign(f.ctx.modelRegistry, {
        getRegisteredNativeProvider: () => ({ getModels: () => [catalogModel] }),
        find: () => catalogModel,
        refresh: async () => {
          catalogModel = refreshed;
          return refresh();
        },
      });
      await f.emit("model_select", { source: "set", model: original });
      assert.deepEqual(f.notifications, [["Could not refresh the llama.cpp model catalog.", "warning"]]);
      assert.equal(f.replacements.length, 1);
      assert.equal(f.ctx.model.contextWindow, original.contextWindow);
      assert.deepEqual(getSupportedThinkingLevels(f.ctx.model), ["off", "low", "medium", "xhigh"]);
      assert.deepEqual(calls.map(({ url }) => new URL(url).pathname), ["/models", "/props"]);
    });
  }
});

test("slot discovery only reuses fresh reasoning props from the same connection", async (t) => {
  for (const scenario of ["matching", "expired", "different headers"]) {
    await t.test(scenario, async (t) => {
      const calls = mockRouter(t);
      let now = 1000;
      t.mock.method(Date, "now", () => now);
      const f = fixture();
      await f.emit("before_agent_start");
      assert.equal(f.replacements.length, 1);

      if (scenario === "expired") now += 3000;
      if (scenario === "different headers") {
        f.ctx.modelRegistry.getApiKeyAndHeaders = async () => ({ ok: true, apiKey: "different" });
      }
      const request = { payload: { model: f.ctx.model.id, messages: [] } };
      await f.emit("before_provider_request", request);
      const expected = scenario === "matching" ? ["/models", "/props", "/models"] : ["/models", "/props", "/models", "/props"];
      assert.deepEqual(calls.map(({ url }) => new URL(url).pathname), expected);

      await f.emit("before_provider_request", request);
      assert.deepEqual(calls.map(({ url }) => new URL(url).pathname), [...expected, "/models", "/props"]);
      await f.emit("session_shutdown");
    });
  }
});

test("shutdown aborts discovery without applying a model or reporting an error", async (t) => {
  let entered;
  const ready = new Promise((resolve) => { entered = resolve; });
  mockRouter(t, async (signal) => {
    entered();
    return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  });
  const f = fixture();
  const pending = f.emit("session_start");
  await ready;
  await f.emit("session_shutdown");
  await pending;
  assert.equal(f.replacements.length, 0);
  assert.deepEqual(f.notifications, []);
});

test("the discovery timeout cancels the request and warns once per model", async (t) => {
  const timeouts = [];
  const abortedAtStart = [];
  let observedAborts = 0;
  let timeoutController;
  t.mock.method(AbortSignal, "timeout", (duration) => {
    timeouts.push(duration);
    timeoutController = new AbortController();
    return timeoutController.signal;
  });
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    abortedAtStart.push(init.signal?.aborted);
    if (init.signal?.aborted) throw init.signal.reason;
    queueMicrotask(() => timeoutController.abort(new DOMException("Discovery timed out", "TimeoutError")));
    return new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => {
      observedAborts++;
      reject(init.signal.reason);
    }, { once: true }));
  });
  const f = fixture();
  const original = f.ctx.model;
  await f.emit("session_start");
  await f.emit("before_agent_start");
  // Discovery catches request failures, so mock assertions could otherwise be swallowed.
  assert.deepEqual(abortedAtStart, [false, false]);
  assert.equal(observedAborts, 2);
  assert.deepEqual(timeouts, [3000, 3000]);
  assert.equal(f.ctx.model, original);
  assert.equal(f.replacements.length, 0);
  assert.deepEqual(f.notifications, [[
    "llama.cpp reasoning discovery failed; keeping Pi's existing settings.", "warning",
  ]]);
});

test("discovery errors keep the original model and warn only once per model", async (t) => {
  t.mock.method(globalThis, "fetch", async () => { throw new Error("secret server details"); });
  const f = fixture();
  const original = f.ctx.model;
  await f.emit("session_start");
  await f.emit("before_agent_start");
  assert.equal(f.ctx.model, original);
  assert.equal(f.notifications.length, 1);
  assert.equal(f.notifications[0][1], "warning");
  assert.doesNotMatch(f.notifications[0][0], /secret/);
});

test("missing capability reporting keeps the original model without warnings", async (t) => {
  mockRouter(t, () => ({}));
  const f = fixture();
  const original = f.ctx.model;
  await f.emit("session_start");
  assert.equal(f.ctx.model, original);
  assert.deepEqual(f.notifications, []);
});

// Pi 1.10+ discovers efforts itself, leaving only the budget field to add.
function nativeModel(overrides = {}) {
  return model({
    thinkingLevelMap: { minimal: null, low: "low", medium: "medium", high: null, xhigh: "xhigh", max: null },
    compat: {
      thinkingFormat: "chat-template", supportsReasoningEffort: false,
      chatTemplateKwargs: { enable_thinking: { $var: "thinking.enabled" }, reasoning_effort: { $var: "thinking.effort" } },
    },
    ...overrides,
  });
}

// With a models.json entry for the provider, every registry lookup returns a new copy.
function copyingRegistry(f, initial) {
  const state = { native: initial, configured: (entry) => ({ ...entry }), error: undefined, refreshed: initial };
  Object.assign(f.ctx.modelRegistry, {
    getRegisteredNativeProvider: () => ({ getModels: () => [state.native] }),
    find: () => state.configured(state.native),
    getError: () => state.error,
    refresh: async () => {
      state.native = state.refreshed;
      return { aborted: false, errors: new Map() };
    },
  });
  return state;
}

test("a copy with its own override still gets the budget for native efforts", async (t) => {
  const calls = mockRouter(t);
  const copy = nativeModel({ name: "My Qwen" });
  const f = fixture(copy);
  copyingRegistry(f, nativeModel()).configured = () => copy;
  await f.emit("session_start");
  assert.equal(f.ctx.model.compat.thinkingTokenBudgetField, "thinking_budget_tokens");
  assert.equal(f.ctx.model.name, "My Qwen");
  assert.deepEqual(calls, []);
});

test("selecting a model applies the refreshed catalog only when it is untouched", async (t) => {
  for (const [name, arrange, applied] of [
    ["untouched copy", () => {}, true],
    ["own override", (state) => { state.configured = (entry) => ({ ...entry, samplingParams: undefined }); }, false],
    ["models.json error", (state) => { state.error = "invalid models.json"; }, false],
  ]) {
    await t.test(name, async (t) => {
      mockRouter(t);
      const f = fixture(nativeModel());
      const state = copyingRegistry(f, f.ctx.model);
      state.refreshed = nativeModel({ contextWindow: 65536 });
      arrange(state);
      f.ctx.model = state.configured(state.native);
      await f.emit("model_select", { source: "set", model: f.ctx.model });
      assert.equal(f.ctx.model.contextWindow, applied ? 65536 : 32768);
    });
  }
});

test("reload replaces the active model only when it can verify the new entry", async (t) => {
  for (const [name, arrange, applied] of [
    ["untouched copy", () => {}, true],
    ["offline", (state, t) => {
      const previous = process.env.PI_OFFLINE;
      process.env.PI_OFFLINE = "1";
      t.after(() => {
        if (previous === undefined) delete process.env.PI_OFFLINE;
        else process.env.PI_OFFLINE = previous;
      });
    }, false],
    ["changed endpoint", (state) => { state.refreshed = { ...state.refreshed, baseUrl: "http://other:8080/v1" }; }, false],
    ["own override", (state) => { state.configured = (entry) => ({ ...entry, samplingParams: undefined }); }, false],
  ]) {
    await t.test(name, async (t) => {
      mockRouter(t);
      const sessionManager = {};
      const previous = fixture(nativeModel());
      previous.ctx.sessionManager = sessionManager;
      copyingRegistry(previous, previous.ctx.model);
      await previous.emit("session_start", { reason: "startup" });
      const active = previous.ctx.model;
      await previous.emit("session_shutdown", { reason: "reload" });

      const reloaded = fixture(active);
      reloaded.ctx.sessionManager = sessionManager;
      const state = copyingRegistry(reloaded, nativeModel());
      state.refreshed = nativeModel({ contextWindow: 65536 });
      arrange(state, t);
      await reloaded.emit("session_start", { reason: "reload" });
      assert.equal(reloaded.ctx.model.contextWindow, applied ? 65536 : 32768);
      assert.equal(reloaded.ctx.model.compat.thinkingTokenBudgetField, "thinking_budget_tokens");
    });
  }
});

test("only an untouched catalog model may be promoted to reasoning", async (t) => {
  for (const [name, configured, promoted] of [
    ["untouched copy", (entry) => ({ ...entry }), true],
    ["explicit reasoning: false", (entry) => ({ ...entry, samplingParams: undefined }), false],
  ]) {
    await t.test(name, async (t) => {
      mockRouter(t);
      const native = model({ reasoning: false, thinkingLevelMap: undefined, compat: {} });
      const f = fixture(native);
      const state = copyingRegistry(f, native);
      state.configured = configured;
      f.ctx.model = state.configured(native);
      await f.emit("session_start");
      assert.equal(f.ctx.model.reasoning, promoted);
    });
  }
});
