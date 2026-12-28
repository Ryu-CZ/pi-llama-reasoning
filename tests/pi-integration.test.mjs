import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
  createAgentSession, createEventBus, ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { props } from "./helpers/model.mjs";
import { registerProvider } from "./helpers/register-provider.mjs";

// Use Pi's actual loader and built-in provider, not reimplementations in the fixture.
const piEntry = import.meta.resolve("@earendil-works/pi-coding-agent");
const { loadExtensions } = await import(new URL("./core/extensions/loader.js", piEntry));
const { createLlamaProvider } = await import(new URL("./extensions/llama/provider.js", piEntry));

test("Pi loader, built-in provider, thinking selector and serializer work together", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-llama-reasoning-"));
  const oldCache = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = dir;
  let session;
  t.after(async () => {
    try {
      await session?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    } finally {
      session?.dispose();
      if (oldCache === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = oldCache;
      await rm(dir, { recursive: true, force: true });
    }
  });
  const requests = [];
  let simulateAutoload = false;
  let exposeSlots = false;
  let serverProps = props;
  const qwenTemplate = "{% if enable_thinking %}think{% endif %}";
  let serverTemplate = qwenTemplate;
  const catalog = { data: [{
    id: "qwen", status: { value: "loaded" }, meta: { n_ctx: 32768 },
    architecture: { input_modalities: ["text"], output_modalities: ["text"] },
  }] };
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push({ path: req.url, headers: req.headers, body: body ? JSON.parse(body) : undefined });
    if (req.url === "/models") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(catalog));
    } else if (req.url === "/props") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ models_autoload: simulateAutoload }));
    } else if (req.url.startsWith("/props?")) {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ...serverProps, chat_template: serverTemplate,
        ...(exposeSlots ? { endpoint_slots: true, total_slots: 1 } : {}),
      }));
    } else if (req.url === "/slots?model=qwen" && exposeSlots) {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify([{ id: 0, is_processing: false }]));
    } else if (req.url === "/v1/chat/completions") {
      if (simulateAutoload) catalog.data[0].status.value = "loaded";
      res.setHeader("Content-Type", "text/event-stream");
      res.end(`data: ${JSON.stringify({
        id: "test", object: "chat.completion.chunk", created: 1, model: "qwen",
        choices: [{ index: 0, delta: { role: "assistant", content: "Hello." }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
      })}\n\ndata: [DONE]\n\n`);
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });
  const root = `http://127.0.0.1:${server.address().port}`;
  const credentials = new InMemoryCredentialStore();
  await credentials.modify("llama.cpp", async () => ({
    type: "api_key", key: "fixture-key", env: { LLAMA_BASE_URL: root },
  }));
  const modelsPath = join(dir, "models.json");
  const runtime = await ModelRuntime.create({
    credentials, modelsPath, modelsStorePath: join(dir, "models-cache.json"), refreshOnCreate: false,
  });
  const { provider } = createLlamaProvider();
  await registerProvider(t, runtime, provider);
  const refresh = await runtime.refresh({ providers: ["llama.cpp"], allowNetwork: true });
  assert.equal(refresh.errors.size, 0);
  const original = runtime.getModel("llama.cpp", "qwen");
  assert.ok(original);
  const piDiscoversEfforts = original.compat?.thinkingFormat === "chat-template";
  const providerBefore = runtime.getProvider("llama.cpp");
  const classifierBefore = runtime.getModelOfType("classifier", "llama.cpp", "qwen");
  let loaded = await loadExtensions([join(process.cwd(), "extensions/index.ts")], dir, createEventBus());
  assert.deepEqual(loaded.errors, []);
  const resourceLoader = {
    getExtensions: () => loaded,
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => "Say hello.", getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [], getAppendSystemPromptSources: () => [],
    extendResources() {},
    async reload() {
      loaded = await loadExtensions([
        new URL("./extensions/llama/index.js", piEntry).pathname,
        join(process.cwd(), "extensions/index.ts"),
      ], dir, createEventBus());
      assert.deepEqual(loaded.errors, []);
    },
  };
  ({ session } = await createAgentSession({
    cwd: dir, agentDir: dir, model: original, modelRuntime: runtime,
    resourceLoader, noTools: true, sessionManager: SessionManager.inMemory(dir),
    settingsManager: SettingsManager.inMemory({
      modelThinkingLevels: { "llama.cpp/qwen": "xhigh" },
      compaction: { enabled: false }, retry: { enabled: false },
    }),
  }));
  const errors = [];
  const beforeBind = requests.length;
  await session.bindExtensions({ onError: (error) => errors.push(error) });
  assert.deepEqual(errors, []);
  const enhanced = session.model;
  function lastCompletionPayload() {
    return requests.findLast((request) => request.path === "/v1/chat/completions").body;
  }
  await t.test("uses native efforts without replacing the provider or catalog", (t) => {
    t.after(() => session.settingsManager.removeModelThinkingLevel("llama.cpp", "qwen"));
    assert.equal(session.thinkingLevel, "xhigh");
    assert.deepEqual(session.getAvailableThinkingLevels(), ["off", "low", "medium", "xhigh"]);
    const discoveryRequests = requests.slice(beforeBind).map(({ path }) => path);
    assert.deepEqual(discoveryRequests, piDiscoversEfforts ? [] : ["/models", "/props?model=qwen"]);
    if (piDiscoversEfforts) {
      assert.equal(enhanced.thinkingLevelMap, original.thinkingLevelMap);
      assert.equal(enhanced.compat.chatTemplateKwargs, original.compat.chatTemplateKwargs);
    }
    assert.equal(runtime.getProvider("llama.cpp"), providerBefore);
    assert.equal(runtime.getModel("llama.cpp", "qwen"), original);
    assert.equal(runtime.getModelOfType("classifier", "llama.cpp", "qwen"), classifierBefore);
  });

  await t.test("serializes native efforts, default budgets and off mode", async () => {
    const budgets = { low: 2048, medium: 8192, xhigh: 16384 };
    for (const level of ["low", "medium", "xhigh", "off"]) {
      session.setThinkingLevel(level);
      await session.prompt("Hello.");
      assert.equal(session.getLastAssistantText(), "Hello.");
      const payload = lastCompletionPayload();
      assert.equal(payload.chat_template_kwargs.enable_thinking, level !== "off");
      assert.equal(payload.chat_template_kwargs.reasoning_effort, level === "off" ? undefined : level);
      assert.equal(payload.chat_template_kwargs.preserve_thinking, piDiscoversEfforts ? undefined : true);
      assert.equal(payload.thinking_budget_tokens, budgets[level]);
    }
  });

  await t.test("respects custom thinking budgets", async (t) => {
    t.after(() => { session.agent.thinkingBudgets = undefined; });
    session.agent.thinkingBudgets = { low: 1024, medium: 4096, high: 12288 };
    for (const [level, budget] of [["low", 1024], ["medium", 4096], ["xhigh", 12288]]) {
      session.setThinkingLevel(level);
      await session.prompt("Hello with a custom budget.");
      const payload = lastCompletionPayload();
      assert.equal(payload.chat_template_kwargs.reasoning_effort, level);
      assert.equal(payload.thinking_budget_tokens, budget);
    }
  });

  await t.test("clamps the budget to leave room for the answer", async (t) => {
    t.after(() => session.setModel(enhanced));
    await session.setModel({ ...enhanced, maxTokens: 4096 });
    session.setThinkingLevel("xhigh");
    await session.prompt("Hello with limited output room.");
    const payload = lastCompletionPayload();
    assert.equal(payload.max_tokens, 4096);
    assert.equal(payload.thinking_budget_tokens, 3072);
  });

  await t.test("restores native efforts and budgets after catalog model replacement", async (t) => {
    const previousLevel = session.thinkingLevel;
    t.after(() => session.setThinkingLevel(previousLevel));
    await session.setModel(original);
    session.setThinkingLevel("medium");
    await session.prompt("Hello after a catalog replacement.");
    assert.deepEqual(session.getAvailableThinkingLevels(), ["off", "low", "medium", "xhigh"]);
    const payload = lastCompletionPayload();
    assert.equal(payload.chat_template_kwargs.reasoning_effort, "medium");
    assert.equal(payload.thinking_budget_tokens, 8192);
  });

  await t.test("reload updates the active enhanced model and keeps the selected effort", async (t) => {
    t.after(() => {
      serverProps = props;
      catalog.data[0].meta.n_ctx = 32768;
      session.settingsManager.removeModelThinkingLevel("llama.cpp", "qwen");
    });
    session.settingsManager.setModelThinkingLevel("llama.cpp", "qwen", "medium");
    session.setThinkingLevel("xhigh");
    serverProps = { chat_template_caps: { supports_reasoning_effort: true, reasoning_effort_levels: ["medium", "xhigh"] } };
    catalog.data[0].meta.n_ctx = 8192;
    await session.reload();
    assert.equal(runtime.getModel("llama.cpp", "qwen").contextWindow, 8192);
    assert.equal(session.model.contextWindow, 8192);
    assert.equal(session.model.maxTokens, 8192);
    assert.deepEqual(session.getAvailableThinkingLevels(), ["off", "medium", "xhigh"]);
    assert.equal(session.thinkingLevel, "xhigh");
    await session.prompt("Use the refreshed model.");
    const payload = lastCompletionPayload();
    assert.equal(payload.chat_template_kwargs.reasoning_effort, "xhigh");
    assert.ok(payload.thinking_budget_tokens > 0, "reload retains the thinking budget");

    const active = session.model;
    serverProps = {};
    catalog.data[0].meta.n_ctx = 12288;
    await session.reload();
    assert.equal(runtime.getModel("llama.cpp", "qwen").contextWindow, 12288);
    assert.equal(session.model, active, "missing effort discovery does not downgrade an enhanced model");

    // A later reload must not replace the active model with a newly overridden catalog entry.
    serverProps = props;
    await writeFile(modelsPath, JSON.stringify({ providers: { "llama.cpp": {
      modelOverrides: { qwen: { contextWindow: 4096, reasoning: false } },
    } } }));
    t.after(() => rm(modelsPath, { force: true }));
    await session.reload();
    assert.equal(runtime.getModel("llama.cpp", "qwen").contextWindow, 4096);
    assert.equal(session.model, active);
    assert.equal(session.thinkingLevel, "xhigh");
  });

  await t.test("reload leaves an unowned copy of an enhanced model alone", async (t) => {
    t.after(() => { catalog.data[0].meta.n_ctx = 32768; });
    // Even an identical chat-template copy could have been supplied by another extension.
    const copy = { ...session.model };
    await session.setModel(copy);
    session.setThinkingLevel("off");
    catalog.data[0].meta.n_ctx = 16384;
    await session.reload();
    assert.equal(runtime.getModel("llama.cpp", "qwen").contextWindow, 16384);
    assert.equal(session.model, copy);
    assert.equal(session.thinkingLevel, "off");
  });

  await t.test("reload preserves active models.json overrides", async (t) => {
    t.after(async () => {
      catalog.data[0].meta.n_ctx = 32768;
      await rm(modelsPath, { force: true });
    });
    await writeFile(modelsPath, JSON.stringify({ providers: { "llama.cpp": {
      modelOverrides: { qwen: { contextWindow: 4096, maxTokens: 1024, reasoning: false } },
    } } }));
    assert.equal((await runtime.refresh({ providers: ["llama.cpp"], allowNetwork: true })).errors.size, 0);
    const overridden = runtime.getModel("llama.cpp", "qwen");
    await session.setModel(overridden);
    catalog.data[0].meta.n_ctx = 16384;
    await session.reload();
    assert.equal(session.model, overridden);
    assert.equal(session.model.contextWindow, 4096);
    assert.equal(session.model.maxTokens, 1024);
    assert.equal(session.model.reasoning, false);
  });

  await t.test("reload also updates an untouched Pi model without native efforts", async (t) => {
    t.after(async () => {
      catalog.data[0].meta.n_ctx = 32768;
      serverProps = props;
      assert.equal((await runtime.refresh({ providers: ["llama.cpp"], allowNetwork: true })).errors.size, 0);
    });
    serverProps = {};
    assert.equal((await runtime.refresh({ providers: ["llama.cpp"], allowNetwork: true })).errors.size, 0);
    await session.setModel(runtime.getModel("llama.cpp", "qwen"));
    session.setThinkingLevel("off");
    catalog.data[0].meta.n_ctx = 16384;
    await session.reload();
    assert.equal(session.model, runtime.getModel("llama.cpp", "qwen"));
    assert.equal(session.model.contextWindow, 16384);
    assert.equal(session.thinkingLevel, "off");
  });

  await t.test("recovers a configured native effort after same-model reselection", async (t) => {
    session.settingsManager.setModelThinkingLevel("llama.cpp", "qwen", "xhigh");
    t.after(() => session.settingsManager.removeModelThinkingLevel("llama.cpp", "qwen"));
    // Older Pi versions clamp the selection before our discovery runs.
    await session.setModel(runtime.getModel("llama.cpp", "qwen"));
    assert.equal(session.thinkingLevel, piDiscoversEfforts ? "xhigh" : "medium");
    await session.prompt("Use my configured reasoning level.");
    assert.equal(lastCompletionPayload().chat_template_kwargs.reasoning_effort, "xhigh");

    // An effective off choice differs from the clamp and should survive rediscovery.
    await session.setModel(runtime.getModel("llama.cpp", "qwen"));
    session.setThinkingLevel("off");
    await session.prompt("Turn off reasoning for this prompt.");
    assert.equal(lastCompletionPayload().chat_template_kwargs.enable_thinking, false);
  });

  await t.test("preserves explicit per-level request budget overrides", async (t) => {
    t.after(() => session.setModel(enhanced));
    await session.setModel({
      ...enhanced,
      samplingParamsByThinkingLevel: { medium: { thinking_budget_tokens: 4096 } },
    });
    session.setThinkingLevel("medium");
    await session.prompt("Hello with a budget.");
    const payload = lastCompletionPayload();
    assert.equal(payload.chat_template_kwargs.reasoning_effort, "medium");
    assert.equal(payload.thinking_budget_tokens, 4096);
  });

  await t.test("selecting a native catalog model applies a changed context size", async (t) => {
    const entry = catalog.data[0];
    t.after(() => { entry.meta.n_ctx = 32768; });
    const selected = runtime.getModel("llama.cpp", "qwen");
    const otherModel = { ...enhanced, id: "another-model" };
    entry.meta.n_ctx = 16384;
    await session.setModel(otherModel);
    await session.setModel(selected);
    assert.equal(session.model.contextWindow, 16384);

    await session.setModel(otherModel);
    const before = requests.length;
    await session.setModel({ ...enhanced, contextWindow: 4096 });
    assert.equal(session.model.contextWindow, 4096);
    assert.equal(requests.length, before, "switching to an overridden model does not query the router");
  });

  await t.test("discovers Inkling-style efforts unless models.json explicitly disables reasoning", async (t) => {
    t.after(() => {
      catalog.data.pop();
      serverTemplate = qwenTemplate;
      serverProps = props;
      return rm(modelsPath, { force: true });
    });
    catalog.data.push({ ...catalog.data[0], id: "inkling" });
    const levels = ["off", "minimal", "low", "medium", "high", "max"];
    serverTemplate = "{{ reasoning_effort }}";
    serverProps = { chat_template_caps: {
      supports_reasoning_effort: true, reasoning_effort_levels: ["none", ...levels.slice(1)], supports_preserve_reasoning: true,
    } };
    const refreshCatalog = async () => {
      assert.equal((await runtime.refresh({ providers: ["llama.cpp"], allowNetwork: true })).errors.size, 0);
      const model = runtime.getModel("llama.cpp", "inkling");
      return model;
    };

    const nativeModel = await refreshCatalog();
    await session.setModel(nativeModel);
    assert.deepEqual(session.getAvailableThinkingLevels(), levels);
    session.setThinkingLevel("max");
    await session.prompt("Use the maximum effort.");
    assert.equal(session.getLastAssistantText(), "Hello.");
    assert.deepEqual(lastCompletionPayload().chat_template_kwargs, {
      enable_thinking: true, reasoning_effort: "max", ...(!piDiscoversEfforts ? { preserve_thinking: true } : {}),
    });
    session.setThinkingLevel("off");
    await session.prompt("Disable reasoning.");
    assert.deepEqual(lastCompletionPayload().chat_template_kwargs, {
      enable_thinking: false, reasoning_effort: "none", ...(!piDiscoversEfforts ? { preserve_thinking: true } : {}),
    });
    assert.equal(lastCompletionPayload().thinking_budget_tokens, undefined);

    await writeFile(modelsPath, JSON.stringify({ providers: { "llama.cpp": { modelOverrides: {
      inkling: { reasoning: false },
    } } } }));
    const disabled = await refreshCatalog();
    await session.setModel(disabled);
    await session.prompt("Reasoning is explicitly disabled in Pi.");
    assert.equal(session.model.reasoning, false);
    assert.equal(lastCompletionPayload().chat_template_kwargs?.reasoning_effort, undefined);
  });

  // Pi copies every provider model on each lookup once models.json mentions the provider.
  const configureModel = async (t, id, override) => {
    const active = session.model;
    t.after(async () => {
      catalog.data[0].meta.n_ctx = 32768;
      await rm(modelsPath, { force: true });
      assert.equal((await runtime.refresh({ providers: ["llama.cpp"], allowNetwork: true })).errors.size, 0);
      await session.setModel(active);
    });
    await writeFile(modelsPath, JSON.stringify({ providers: { "llama.cpp": { modelOverrides: { [id]: override } } } }));
    assert.equal((await runtime.refresh({ providers: ["llama.cpp"], allowNetwork: true })).errors.size, 0);
    await session.setModel(runtime.getModel("llama.cpp", "qwen"));
    session.setThinkingLevel("medium");
  };

  await t.test("an override for another model keeps budgets", async (t) => {
    await configureModel(t, "another-model", { contextWindow: 4096 });
    await session.prompt("Hello with another model overridden.");
    assert.equal(lastCompletionPayload().chat_template_kwargs.reasoning_effort, "medium");
    assert.equal(lastCompletionPayload().thinking_budget_tokens, 8192);
  });

  await t.test("an override for another model keeps reload catalog updates", async (t) => {
    await configureModel(t, "another-model", { contextWindow: 4096 });
    catalog.data[0].meta.n_ctx = 16384;
    await session.reload();
    assert.equal(session.model.contextWindow, 16384);
    assert.equal(session.thinkingLevel, "medium");
  });

  await t.test("an override for another model keeps selection catalog updates", async (t) => {
    await configureModel(t, "another-model", { contextWindow: 4096 });
    const selected = runtime.getModel("llama.cpp", "qwen");
    await session.setModel({ ...enhanced, id: "another-model" });
    catalog.data[0].meta.n_ctx = 12288;
    await session.setModel(selected);
    assert.equal(session.model.contextWindow, 12288);
  });

  await t.test("an override unrelated to reasoning keeps budgets", async (t) => {
    await configureModel(t, "qwen", { name: "My Qwen" });
    await session.prompt("Hello with a renamed model.");
    assert.equal(session.model.name, "My Qwen");
    assert.equal(lastCompletionPayload().chat_template_kwargs.reasoning_effort, "medium");
    assert.equal(lastCompletionPayload().thinking_budget_tokens, 8192);
  });

  await t.test("reuses unsupported effort discovery without skipping fresh slot status checks", async (t) => {
    const active = session.model;
    t.after(async () => {
      serverProps = props;
      exposeSlots = false;
      await session.setModel(active);
    });
    serverProps = {};
    exposeSlots = true;
    assert.equal((await runtime.refresh({ providers: ["llama.cpp"], allowNetwork: true })).errors.size, 0);
    await session.setModel(enhanced);
    await session.setModel(runtime.getModel("llama.cpp", "qwen"));
    for (let i = 0; i < 2; i++) {
      const before = requests.length;
      await session.prompt("Use slot pinning without native efforts.");
      const probes = requests.slice(before);
      assert.equal(probes.filter(({ path }) => path === "/props?model=qwen").length, 1);
      assert.equal(probes.filter(({ path }) => path === "/models").length, i === 0 ? 2 : 1);
      assert.equal(lastCompletionPayload().id_slot, 0);
    }
  });

  await t.test("autoloads on generation, then discovers efforts and pins once loaded", async () => {
    const entry = catalog.data[0];
    entry.source = "preset"; // Older supported Pi versions only autoload presets.
    entry.status.value = "unloaded";
    simulateAutoload = true;
    exposeSlots = true;
    const before = requests.length;
    assert.equal((await runtime.refresh({ providers: ["llama.cpp"], allowNetwork: true })).errors.size, 0);
    const unloaded = runtime.getModel("llama.cpp", "qwen");
    // Newer Pi preserves previously discovered capabilities while a model is unloaded.
    assert.equal(unloaded?.reasoning, piDiscoversEfforts);
    await session.setModel(unloaded);
    await session.prompt("Autoload on this request.");
    assert.equal(session.getLastAssistantText(), "Hello.");
    assert.equal(entry.status.value, "loaded");
    assert.ok(!requests.slice(before).some(({ path }) => path.startsWith("/props?") || path.startsWith("/slots")),
      "no model-specific probes before the router autoloads on generation");
    const first = lastCompletionPayload();
    assert.equal(first.thinking_budget_tokens, undefined);
    assert.equal(first.id_slot, undefined);
    assert.equal(first.cache_prompt, undefined);

    assert.equal((await runtime.refresh({ providers: ["llama.cpp"], allowNetwork: true })).errors.size, 0);
    const refreshed = runtime.getModel("llama.cpp", "qwen");
    assert.equal(refreshed?.reasoning, true);
    await session.setModel(refreshed);
    session.setThinkingLevel("medium");
    await session.prompt("Use the loaded model.");
    assert.equal(session.getLastAssistantText(), "Hello.");
    assert.deepEqual(session.getAvailableThinkingLevels(), ["off", "low", "medium", "xhigh"]);
    const next = lastCompletionPayload();
    assert.equal(next.chat_template_kwargs.reasoning_effort, "medium");
    assert.equal(next.thinking_budget_tokens, 8192);
    assert.equal(next.id_slot, 0);
    assert.equal(next.cache_prompt, true);
  });

  assert.ok(requests.every((request) => request.headers.authorization === "Bearer fixture-key"));
  assert.deepEqual(errors, []);
});
