import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { createAgentSession, createEventBus, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";

import { registerProvider } from "./helpers/register-provider.mjs";

const piEntry = import.meta.resolve("@earendil-works/pi-coding-agent");
const { loadExtensions } = await import(new URL("./core/extensions/loader.js", piEntry));
const { createLlamaProvider } = await import(new URL("./extensions/llama/provider.js", piEntry));

test("real Pi sessions forward distinct stable slot IDs through the built-in provider", { timeout: 15000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-slot-integration-"));
  const oldCache = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = dir;
  const sessions = [];
  const errors = [];
  t.after(async () => {
    for (const session of sessions) {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      session.dispose();
    }
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    if (oldCache === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = oldCache;
    await rm(dir, { recursive: true, force: true });
    assert.deepEqual(errors, [], "including extension shutdown errors");
  });
  const requests = [];
  let totalSlots = 2;
  const catalog = { data: [{ id: "qwen", status: { value: "loaded" }, meta: { n_ctx: 8192 } }] };
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    assert.equal(req.headers.authorization, "Bearer test-key");
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/models") res.end(JSON.stringify(catalog));
    else if (req.url.startsWith("/props")) res.end(JSON.stringify({ total_slots: totalSlots, endpoint_slots: true }));
    else if (req.url.startsWith("/slots")) res.end(JSON.stringify(Array.from({ length: totalSlots }, (_, id) => ({ id, is_processing: false }))));
    else if (req.url === "/v1/chat/completions") {
      requests.push(JSON.parse(body));
      res.setHeader("Content-Type", "text/event-stream");
      res.end(`data: ${JSON.stringify({ id: "test", object: "chat.completion.chunk", created: 1, model: "qwen",
        choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
    } else { res.writeHead(404); res.end(); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const root = `http://127.0.0.1:${server.address().port}`;

  const controlBuses = new WeakMap();
  const inRequestControlResults = [];
  const controllerPath = join(dir, "slot-controller.ts");
  await writeFile(controllerPath, `
    export default function (pi) {
      pi.on("session_start", () => {
        let result;
        pi.events.emit("pi-llama-reasoning:set-slot-management", {
          enabled: false, reply: (value) => { result = value; },
        });
        if (!result?.ok || result.enabled) throw new Error("Slot handoff failed");
      });
      pi.on("before_provider_request", () => {
        pi.events.emit("pi-llama-reasoning:set-slot-management", {
          enabled: false,
          reply: (result) => pi.events.emit("test:slot-control-result", result),
        });
      });
    }
  `);

  const pausePath = join(dir, "pause-after-pin.ts");
  await writeFile(pausePath, `
    export default function (pi) {
      pi.on("before_provider_request", async ({ payload }) => {
        let pause;
        pi.events.emit("test:before-dispatch", { payload, wait: (promise) => { pause = promise; } });
        await pause;
      });
      pi.on("agent_settled", ({ aborted }) => pi.events.emit("test:settled", aborted));
    }
  `);

  async function start(controlFirst = false) {
    const credentials = new InMemoryCredentialStore();
    await credentials.modify("llama.cpp", async () => ({ type: "api_key", key: "test-key", env: { LLAMA_BASE_URL: root } }));
    const runtime = await ModelRuntime.create({ credentials, modelsPath: null,
      modelsStorePath: join(dir, "models.json"), refreshOnCreate: false });
    await registerProvider(t, runtime, createLlamaProvider().provider);
    assert.equal((await runtime.refresh({ providers: ["llama.cpp"], allowNetwork: true })).errors.size, 0);
    const events = createEventBus();
    events.on("test:slot-control-result", (result) => { inRequestControlResults.push(result); });
    const paths = [join(process.cwd(), "extensions/index.ts"), pausePath];
    if (controlFirst) paths.unshift(controllerPath);
    const loaded = await loadExtensions(paths, dir, events);
    assert.deepEqual(loaded.errors, []);
    const resourceLoader = {
      getExtensions: () => loaded, getSkills: () => ({ skills: [], diagnostics: [] }),
      getPrompts: () => ({ prompts: [], diagnostics: [] }), getThemes: () => ({ themes: [], diagnostics: [] }),
      getAgentsFiles: () => ({ agentsFiles: [] }), getSystemPrompt: () => "Reply OK.",
      getSystemPromptSource: () => undefined, getAppendSystemPrompt: () => [], getAppendSystemPromptSources: () => [],
      extendResources() {}, async reload() {},
    };
    const { session } = await createAgentSession({ cwd: dir, agentDir: dir, model: runtime.getModel("llama.cpp", "qwen"),
      modelRuntime: runtime, resourceLoader, noTools: true, sessionManager: SessionManager.inMemory(dir),
      settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }) });
    await session.bindExtensions({ onError: (error) => errors.push(error) });
    sessions.push(session);
    controlBuses.set(session, events);
    return session;
  }

  const a = await start();
  const b = await start();
  for (const session of [a, b, a, b]) {
    await session.prompt("Hello");
    assert.equal(session.getLastAssistantText(), "OK");
  }
  assert.deepEqual(requests.map((r) => r.id_slot), [0, 1, 0, 1]);
  assert.ok(requests.every((r) => r.cache_prompt === true));

  // A changed server slot count is rediscovered rather than reusing an invalid ID.
  totalSlots = 1;
  await b.prompt("After a server change");
  assert.equal(requests.at(-1).id_slot, undefined);
  await a.prompt("Still valid");
  assert.equal(requests.at(-1).id_slot, 0);

  // Explicit serializer values survive the actual extension hook, including cache disable.
  await a.setModel({ ...a.model, samplingParamsByThinkingLevel: { off: { id_slot: 0, cache_prompt: false } } });
  a.setThinkingLevel("off");
  await a.prompt("Explicit settings");
  assert.equal(requests.at(-1).id_slot, 0);
  assert.equal(requests.at(-1).cache_prompt, false);

  // The later hook sees our pin but holds the request before the built-in provider dispatches it.
  const qwenA = a.model;
  const qwenB = b.model;
  const eventsA = controlBuses.get(a);
  for (const aborted of [false, true]) {
    totalSlots = 2;
    const before = requests.length;
    const { promise: pinned, resolve: onPin } = Promise.withResolvers();
    const { promise: paused, resolve: unblock } = Promise.withResolvers();
    const { promise: settled, resolve: onSettled } = Promise.withResolvers();
    const stopPause = eventsA.on("test:before-dispatch", ({ payload, wait }) => {
      wait(paused);
      onPin(payload);
    });
    const stopSettled = eventsA.on("test:settled", onSettled);
    const run = a.prompt("Paused after receiving a pin");
    let abort;
    try {
      assert.equal((await pinned).id_slot, 0);
      await a.setModel({ ...qwenA, id: "other" });
      if (aborted) abort = a.abort();
      await b.prompt("Competing for qwen while A is paused");
      assert.equal(requests.length, before + 1);
      assert.equal(requests.at(-1).id_slot, 1, "B must not claim A's pending pin");
    } finally {
      unblock();
      await Promise.all([run, abort]);
      stopPause();
      stopSettled();
    }
    assert.equal(await settled, aborted);
    assert.deepEqual(requests.slice(before).map((request) => request.id_slot), aborted ? [1] : [1, 0]);
    totalSlots = 1;
    await b.prompt("A settled, so slot 0 is free");
    assert.equal(requests.at(-1).id_slot, 0);
    await b.setModel({ ...qwenB, id: "other" });
    await b.setModel(qwenB);
    await a.setModel(qwenA);
  }

  // A controller loaded first can hand off at startup, independently of our session_start order.
  await a.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  await b.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  const c = await start(true);
  await c.prompt("Managed elsewhere");
  assert.equal(requests.at(-1).id_slot, undefined);
  assert.equal(requests.at(-1).cache_prompt, undefined);
  let result;
  controlBuses.get(c).emit("pi-llama-reasoning:set-slot-management", {
    enabled: true, reply: (value) => { result = value; },
  });
  assert.deepEqual(result, { ok: true, enabled: true });
  await c.prompt("Automatic management restored");
  assert.equal(requests.at(-1).id_slot, 0);
  assert.equal(requests.at(-1).cache_prompt, true);
  assert.deepEqual(inRequestControlResults, [
    { ok: true, enabled: false },
    { ok: false, enabled: true, reason: "busy" },
  ]);
  assert.deepEqual(errors, []);
});
