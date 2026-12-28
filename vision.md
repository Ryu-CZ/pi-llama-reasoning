# Vision

## Goal

Seamlessly fix the gaps in Pi’s llama.cpp integration, starting with reasoning controls.

Users connect to a router, load a model, and use Pi’s normal controls. Supported reasoning levels come from the model, not a hardcoded assumption. No parallel provider, model manager, or configuration workflow.

Only add functionality missing from built-in Pi. Other integration gaps need evidence and a defined scope before implementation.

## Current scope

- Discover native reasoning efforts for the selected, loaded router model.
- Expose those efforts through Pi’s existing thinking selector.
- Send the selected effort with Pi’s corresponding thinking token budget, without changing sampling or budget settings.
- Preserve explicit reasoning configuration; fall back when discovery is unavailable.
- Automatically pin sessions to available server slots and expose read-only slot inspection.

No changes to authentication, model loading, downloads, classifiers, or other providers.

## Slot-management control

Other extensions can emit `pi-llama-reasoning:set-slot-management` through `pi.events`, following the same namespaced `set-*` convention as pi-minimal-footer. This controls only automatic slot management in the receiving extension runtime, not the server or other Pi processes.

```typescript
pi.on("session_start", (_event, ctx) => {
  let result: { ok: boolean; enabled: boolean; reason?: string } | undefined;
  pi.events.emit("pi-llama-reasoning:set-slot-management", {
    enabled: false, // true returns control to this extension
    reply: (value: { ok: boolean; enabled: boolean; reason?: string }) => { result = value; },
  });
  if (!result?.ok) {
    ctx.ui.notify(`Slot handoff unavailable: ${result?.reason ?? "extension absent or unsupported"}`, "warning");
    return;
  }
  // Start managing slots only after the acknowledgement.
});
```

Contract:

- `enabled` must be a boolean. Default is true. Changes are memory-only; emit from `session_start` again after reload, resume, fork, or new session. All extension factories have registered listeners by then, so handler load order does not matter. Do not emit from a factory before other extensions have loaded.
- Optional `reply` receives `{ ok, enabled, reason? }` synchronously. `enabled` reports the resulting state. `pi.events.emit()` itself returns nothing; do not await it as an RPC. No reply means the listener is absent or unsupported. Use the callback for a reliable handoff; a bare `{ enabled: false }` is also accepted.
- Changing state while Pi is busy or slot discovery is pending returns `ok: false, reason: "busy"`. No deferred changes are queued. Retry when idle. Repeating the current state is an acknowledged no-op, including while busy.
- Invalid object payloads return `invalid-request`; non-object payloads are ignored. A failed lease release returns `cleanup-failed`, keeps management enabled, and exposes no database details. Without a callback, rejected object requests warn when a session context is available.
- Turning off first releases this instance's lease and clears its slot footer. Subsequent requests skip slot discovery, allocation, and payload rewriting entirely, including explicit slot/cache fields. Reasoning discovery and manual `/slots` inspection remain available. Turning on allocates on the next eligible request, not at the control event.
- The listener is removed at shutdown. No settings files, server presets, or other sessions are changed. This is not an ownership arbitration protocol: cooperating extensions must agree on one controller. The last accepted setting wins. Stop the external controller before re-enabling ours.
- Only the agent request hook is affected. Direct model-registry calls do not automatically participate. This does not reserve a server slot or guarantee cache retention.

Verification uses Pi's real event bus, loader and built-in provider. A controller extension loaded before this extension disables management at startup; requests then omit injected slot/cache fields, and an idle enable restores them. A handoff attempted inside the real request hook is rejected as busy. Unit tests cover disabled discovery, independent reasoning/inspection, lease release, idempotence, busy/pending rejection, invalid input, failed cleanup, and shutdown unsubscription. All 59 tests pass on Node 22.19.0 and 26.10.0 with pinned Pi 1.5.2; typecheck, package dry-run, and diff checks pass. No live-server handoff was tested.

## Session slot pinning

### Problem

Two Pi sessions using the same llama.cpp model can displace each other’s cached conversation prefixes. Pi does not currently assign a stable llama.cpp slot to each session; it leaves slot selection to the server. Automatic prefix matching can work, but it does not guarantee separate slots for separate sessions. Repeated prompt evaluation makes alternating agents slow, especially with long contexts.

Multiple slots, parallel requests, continuous batching, and unified KV cache do not establish session-to-slot affinity. Idle-slot caching helps retain prefixes but is a separate mechanism.

### Solution

Enable pinning automatically when the selected loaded model exposes valid slot information. Retain Pi’s built-in provider and generation transport:

- Discover the actual slot count for the selected, loaded model without loading or waking models.
- Assign each participating Pi session a stable slot, coordinated across Pi processes for the same server and model. Hashing session IDs modulo slot count is not sufficient: two sessions can collide.
- Use `before_provider_request` to add `id_slot` and enable `cache_prompt` when not explicitly configured. Preserve explicit request values; account for explicit slot assignments when allocating automatic ones.
- Keep the assignment across turns. Release it when no longer needed and recover abandoned assignments after crashes. Revalidate after server/model changes.
- If discovery fails or no slot is available, keep the request unchanged and warn that pinning is unavailable. Never silently claim isolation or automatically assign a slot already leased to another participating session. Explicit conflicting assignments remain unchanged and produce a warning; they can bypass cooperative ownership.

This coordinates participating extension instances, not arbitrary clients. Other clients can still target the same slots. Pinning also cannot prevent eviction under shared KV memory pressure, model reloads, or cache changes caused by differences in the serialized prompt. It is not a reservation of context capacity or a replacement for server cache configuration.

### Make slot usage inspectable

`/slots` exposes a read-only tree rooted at the selected model, with each server slot as a child and its counters and local lease as separate leaves. Single-slot and final branches end with `└─`; earlier branches retain `│` indentation. Only formatting changes: discovery and lease operations remain the same. Show slot ID, busy/idle state, context limit, reported prompt/cache counters, and which slots are leased by participating Pi sessions. Keep server observations separate from local lease ownership: llama.cpp’s slot response does not identify the owning Pi session. Label unavailable or stale observations rather than implying a reservation or reporting zero usage.

Use the model-specific router endpoint `GET /v1/slots?model=…`; `/v1/props?model=…` reports `total_slots` and whether the slots endpoint is enabled. Do not enable endpoints, change server settings, or load models just to inspect them. The footer shows the assigned slot or fallback state. Inspection neither allocates nor releases leases.

### Footer settings

The slot module reads `piLlamaReasoning.slotStatus` from Pi’s effective settings at session startup. A settings object can override known message keys with strings. Missing or invalid values use the built-in defaults. Setting `slotStatus` to `false` clears the footer entry and suppresses future footer messages. Warning notifications, slot pinning, and manual inspection remain active.

### Coordination and lifecycle

Each request discovers the loaded model’s current slot count and state, with a three-second network deadline and Pi’s resolved endpoint, credentials, and headers. Reject malformed or inconsistent reports. Skip newly claimed busy slots; retain an existing assignment even while it is busy. Discovery is independent of reasoning support.

A lazily opened SQLite database at `$XDG_CACHE_HOME/pi-llama-reasoning/slots.sqlite` (default `~/.cache/pi-llama-reasoning/slots.sqlite`) coordinates participating processes using atomic transactions. Node’s built-in SQLite needs no package dependency; Node 22 may emit an experimental warning when first used. Scope keys hash the normalized router URL and model ID; localhost and 127.0.0.1 are normalized together. Other aliases, separate user caches, machines, or PID namespaces are outside this coordination boundary. No prompts or credentials are stored. Existing cache paths are trusted; use a private local user cache, not an untrusted or cross-host shared directory. SQLite write contention has a 200 ms budget rather than blocking Pi for seconds.

Each extension instance has a unique owner token, including separate sessions in one PID. Release its lease on model changes and shutdown, including reload/session replacement. On allocation, reclaim leases only when their PID is definitely dead; permission errors and PID reuse conservatively retain ownership. No timer expires a live owner. A session switch or changed endpoint/model scope releases previous ownership. Server changes are revalidated on the next request, but a restart can still race that observation.

The tested llama.cpp build wraps explicit nonnegative slot IDs modulo its slot count. Normalize only the lease lookup; preserve the original outgoing ID. Preserve explicit `cache_prompt` values, including false; add true only when absent. An explicit automatic-selection value such as `id_slot: -1` bypasses pinning. Later payload-rewriting extensions can still override this extension’s result.

No provider replacement, global settings writes, model loading, or live server changes are needed. Unpinned fallback is deliberate: it preserves Pi availability but can displace a pinned session’s cache. This is not a server-side reservation or strict isolation.

### Verification and remaining evidence

Tests cover concurrent allocation by independent child processes, stable ownership, exhaustion, explicit conflicts, busy slots, crash recovery, rollback, and cleanup. A local HTTP fixture with Pi’s real loader/provider/serializer verifies two independent session runtimes forwarding alternating slot IDs 0/1/0/1, explicit request settings, and a changed server slot count. This is not a live two-slot llama.cpp test.

The user subsequently approved configuring the live model for multiple slots with the full shared context available to one active request. The live multi-slot and near-full-pool checks below passed. Pinning remains best-effort, not a complete cache fix.

### Local inspection and request test

Tested a local router with loaded model `Qwen3.8-27B-Q4_K_M`, backed by `Qwen3.8-27B-UD-Q4_K_M.gguf`, on llama.cpp `b12277-7c2653acc`:

- `/v1/props?model=…` reported `total_slots: 1`, `endpoint_slots: true`, and metrics disabled. The running model uses `--parallel 1`, `--kv-unified`, `--cont-batching`, and `--cache-idle-slots`.
- `GET /v1/slots?model=…` exposed slot ID, busy state, task ID, context limit, and prompt processing/cache counters without server changes.
- A 64-output-token chat request through the router accepted `id_slot: 0` and `cache_prompt: true`. Inspection observed slot 0 change from idle to busy and back to idle. The response reported 28 prompt tokens and zero cached tokens.
- Idle snapshots reported zero processed/cache counters even though a prompt token count remained. These counters must not be presented as total resident KV usage or total RAM prompt-cache occupancy.

After implementation, a real Pi 1.5.2 session loaded this extension and made two short requests to the same live model. Both outgoing requests carried `id_slot: 0` and `cache_prompt: true`; both returned `OK`. Pi reported 690 uncached input tokens on the first request and 691 cache-read tokens with 19 new input tokens on the follow-up. The `/slots` command reported slot 0 idle, its context/prompt counters, and this session’s lease. The session used a temporary cache directory and released its lease at shutdown.

These initial checks verified live Pi integration, inspectability, and single-session cache reuse only. No presets or server processes were changed during those checks; generation tests did change slot/cache state.

### Live multi-slot setup and verification

With explicit user approval, changed only the tested Q4_K_M preset: `parallel = 2` and `cache-idle-slots = false`. Retained `ctx-size = 122880`, `kv-unified = true`, `cont-batching = true`, `slots = true`, Q8 K/V, and the existing RAM cache budget. Reloaded the preset catalog and this model only; Other models stayed loaded and other presets and backends were untouched.

The first live two-process test failed its cache-reuse assertion with `cache-idle-slots = true`: both processes had stable distinct IDs and ran concurrently, but one follow-up reprocessed all 948 prompt tokens. In this build, starting a task saves and clears other idle slots under unified KV (`server-context.cpp`, `TAG_IDLE_SLOT_CLEAR`), while selecting an explicit empty slot can bypass the RAM prompt-cache restore path. Stable slot selection alone did not solve that interaction. Keep this failed trial in the evidence; do not recommend enabling eager idle-slot clearing for this tested pinning setup.

Disabling eager clearing resolved the observed failure. Two independent Pi 1.5.2 processes, sharing a temporary lease cache and loading this extension, made simultaneous requests on slots 0 and 1. Inspection observed both slots busy. Alternating follow-ups retained IDs 0/1 and each reported 927 cache-read tokens with 19 fresh input tokens. Both sessions shut down without extension errors.

Both slots reported a 122,880-token context limit. The installed source sets `n_ctx_seq = n_ctx` when unified KV is enabled, rather than dividing by the number of sequences. A native `/completion` request on slot 0 evaluated 122,500 synthetic input tokens plus one output token without truncation, taking about 54.8 seconds. Slot 1 was idle with 947 cached tokens at the start. Logs confirmed it was purged when the shared pool filled, and its prompt counter became zero. This verifies near-full-pool use by one active request and reclamation of idle contents, not 122,880 independent tokens per slot. Two concurrently active contexts must fit in the shared pool together.

The two-process Pi test passed again after the large-context check, with the same 927-token cache reuse for both follow-ups. Total GPU usage after the large-context test was about 23,651 MiB with 505 MiB free; this is the observed whole-GPU state, not an isolated KV allocation measurement.

### Current live capacity: three slots

The user subsequently requested three local slots for two subagents plus a possible background memory task; the paid main agent runs remotely and does not consume one. Raised only this model’s `parallel` setting from 2 to 3 and reloaded it, preserving the 122,880-token unified pool and disabled eager idle-slot clearing. All three slots report the full context limit; simultaneously active contexts share the total pool.

A live check with three independent Pi processes observed slots 0/1/2 busy together. All three follow-ups retained their slot and each reused 927 cache-read tokens with 19 fresh tokens. All processes shut down without extension errors. Other loaded models were unaffected. The earlier 122,500-token generation check used two configured slots; with three, full per-slot limits and shared-KV configuration were rechecked, not another near-full-pool generation.

## Preview animation

`media/preview-animation.html` is a self-contained, silent 26.5-second loop (4.5 seconds for the static default-thinking scene, ten seconds for reasoning discovery/selection/generation, and six seconds for each slot scene): default thinking choices → native effort discovery → possible cache displacement without pinning → stable separate slot assignments. The reasoning example is scoped to Pi 1.5.2 and Qwen. Its enhanced scene starts with unknown levels (`?`) in Pi, shows a blue discovery request and response, reveals the supported levels, selects medium — the chosen segment turns Pi’s warm white while the other levels stay blue — then changes the same connection and outgoing pulse to Pi’s warm white for generation. The Pi frame stays warm white and the attached extension tab stays blue. In that ten-second scene, unknown levels hold for one second; discovery travels out at 1–2.2s and returns at 2.6–3.8s; levels reveal at 3.8–4.4s; medium is selected at 5.2s; Pi sends at 6.5–7.8s; the final state holds until 10s. Discovery is one logical exchange, not a claim about HTTP request count or discovery frequency. The displacement is illustrative, not a claim that every unpinned request loses cache; pinning supports but cannot guarantee cache reuse. Slot scenes run three one-shot two-second beats (A → B → A): request arrival, cache displacement/build or reuse, then a held result. They do not repeat pulses or invalidation flashes during the hold. The opening GIF poster remains a simple static feature preview. Explanation scenes use persistent “Without extension” / “With extension” labels, outcome-first headlines, short captions, and stationary diagrams; colour-matched cache blocks and one-shot motion carry the comparison. GIF export disables dithering to keep dark surfaces clean at thumbnail size.

Open the HTML in a browser; click or Space pauses, arrow keys step between scenes. `?verify&t=17` freezes an exact point for inspection. Reduced-motion preferences start playback paused. Canvas rendering uses the same deterministic `renderAt(seconds)` timeline for playback and export, avoiding compositor timing differences.

Run `node media/render-preview.mjs` with Node 22+, Chromium, FFmpeg with libx264, ImageMagick, and gifsicle on PATH. It renders `media/pi-preview.gif` (320×200, 32-colour palette, then gifsicle `-O3` to merge identical held frames and store only changed regions) and a 640×400 H.264 MP4 at 10 fps, plus `/tmp/pi-animation-storyboard.png`. The compact GIF keeps the full timing and holds at 67 KB instead of 108 KB. The GIF holds the simplified static `media/preview.png` for 3.5 seconds before the 26.5-second animation (30 seconds total); the MP4 runs for 26.5 seconds. Export durations come from the HTML timeline to keep playback and encoded timing aligned. Both exports retain the gallery’s 16:10 aspect ratio. Following pi-herdr-flock’s metadata convention, `pi.image` points to `media/pi-preview.gif` and `pi.video` to `media/preview-animation.mp4`. The README uses the separate detailed comparison at `media/readme-preview.png`; `media/preview.png` remains the static thumbnail asset. Render that comparison from `media/readme-preview.svg` with `rsvg-convert -w 1600 -h 1080 media/readme-preview.svg -o media/readme-preview.png`, and keep the SVG as its source. The static comparison reuses the animation's cues: the chosen effort is filled in Pi's warm white while the other levels stay blue, cache blocks are owned by agent colour, and the unpinned slot is labelled "A's cache lost" / "B takes slot 0" instead of a separate slot caption. Slot-panel captions and ownership labels use blue A / amber B badges, matching the video's agent identities; surrounding text stays warm white or muted so colour identifies the agent rather than the whole sentence.

## Integration overview

```mermaid
flowchart LR
    subgraph Pi["Pi"]
        UI["Pi controls"]
        Client["Built-in llama.cpp client"]
        Ext["pi-llama-reasoning extension"]
        UI -->|Select model and thinking level| Client
        Ext -->|Expose supported levels| UI
        Ext -->|Effort mapping and slot assignment| Client
    end
    Router["llama.cpp router"]
    Client -->|Model management and chat requests| Router
    Router -->|Stream responses| Client
    Ext <-->|Read model capabilities and slot state| Router
```

The README uses the PNG export at `media/integration-flow-lr-dark.png` so the same diagram works outside GitHub. Regenerate it when this flowchart changes.

## Information flow

Rendered overview: [reasoning-flow.png](media/reasoning-flow.png).

Pi owns the provider, authentication, model management, thinking selector, and request serializer. Pi 1.10+ discovers native efforts for its catalog, so the extension only adds the budget field. Otherwise the extension discovers them. Either way it replaces only the active session model with an enhanced copy.

```mermaid
%%{init: {"theme": "neutral", "fontFamily": "monospace", "sequence": {"noteMargin": 40, "width": 240, "mirrorActors": false}}}%%
sequenceDiagram
    participant Pi as Pi
    participant Ext as pi-llama-reasoning
    participant Router as llama.cpp router

    Note over Pi: Built-in login and catalog<br/>Model loading and selection
    Pi->>Ext: Session start, model selection, reload, or before prompt
    alt Pi already mapped native efforts (Pi 1.10+)
        Note over Ext: Keep Pi's map and kwargs<br/>No discovery requests
        Ext->>Pi: pi.setModel(copy with budget field)
    else Eligible entry without native efforts
        Ext->>Pi: Resolve model endpoint, credentials, and headers
        Pi-->>Ext: Existing connection details
        Ext->>Router: GET /models
        Router-->>Ext: Selected model status
        opt Selected model is loaded
            Ext->>Router: GET /props?model=selected-id
            Router-->>Ext: chat_template_caps
            Note over Ext: Require supports_reasoning_effort<br/>Read reasoning_effort_levels
            opt Reported efforts are supported Pi labels
                Ext->>Pi: pi.setModel(enhanced copy)
                Note over Pi: thinkingLevelMap<br/>chat-template kwargs<br/>budget field
            end
        end
    end
    Pi->>Pi: Thinking selector reads the active map
    Pi->>Router: Built-in serializer: POST /v1/chat/completions<br/>reasoning_effort + thinking_budget_tokens
    Router-->>Pi: Stream model response
```

The injected `compat.chatTemplateKwargs` are metadata for Pi’s existing serializer, not a second HTTP client for generation. The extension also retains the Qwen toggle/preservation behavior where applicable. It enables `compat.thinkingTokenBudgetField: "thinking_budget_tokens"` when neither an explicit budget field nor a legacy budget flag is configured. Pi’s serializer then sends the level’s resolved budget alongside its native effort. It does not change budget settings, sampling, the provider catalog, or persistent settings.

Missing or unsupported capabilities and discovery failures leave the model unchanged. The loaded-status guard is best-effort: a shared router can change state between `/models` and `/props`. The request path was verified against a live router with Qwen4; see Verification below.

## Design decisions

### Keep the built-in provider

Pi 1.5.2 exposes `pi.setModel()`, which accepts a model copy with an updated thinking map and compatibility settings. The selector and request serializer use that copy.

The extension updates only the active session model. It does not register a provider, mutate the provider catalog, or write settings. This avoids copying Pi’s model-management and authentication code.

### Discover capabilities through llama.cpp

Check `/models` first. Query `/v1/props?model=…` only when the selected model is reported as loaded; querying an unloaded or sleeping model can load or wake it. A shared router can change state between these requests, so the status check is best-effort.

Example `/props` fields:

```json
{
  "chat_template_caps": {
    "supports_reasoning_effort": true,
    "supports_preserve_reasoning": true,
    "reasoning_effort_levels": ["low", "medium", "xhigh"]
  }
}
```

This is a llama.cpp-specific interface, not an OpenAI standard. llama.cpp infers efforts by probing template rendering with `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`. Identical renders may collapse aliases; custom names may be missed.

Only expose recognized, reported efforts. Interpret the server's explicit `none` as Pi's `off`; do not invent aliases such as `high` → `xhigh`. Missing, empty, or unrecognized lists leave Pi’s model unchanged.

### Reuse Pi’s serializer

The enhanced model uses `thinkingFormat: "chat-template"`. Template kwargs resolve through Pi’s existing variables:

- `thinking.enabled`: Pi’s existing thinking toggle, where present.
- `thinking.effort`: selected native effort from the thinking map; omitted when off.
- `preserve_thinking`: retained for Pi’s Qwen toggle path, or enabled when the server reports preservation support.

Selecting `medium` for the Qwen example sends:

```json
{
  "chat_template_kwargs": {
    "enable_thinking": true,
    "preserve_thinking": true,
    "reasoning_effort": "medium"
  },
  "thinking_budget_tokens": 8192
}
```

llama.cpp merges these kwargs over server defaults. Reasoning forwarding needs no separate request-rewriting hook; slot pinning uses the payload hook independently.

### Keep effort, budgets, and off support separate

- Native effort changes the template’s reasoning instructions; it is not a fixed token count.
- Enable Pi’s existing budget serializer rather than defining another effort-to-budget map. Pi 1.5.2 uses 1024 / 2048 / 8192 / 16384 for minimal / low / medium / high; xhigh and max share high’s budget. Custom `thinkingBudgets` are honored. Pi clamps the budget to reserve 1024 answer tokens under the output ceiling; if no positive budget remains, Pi omits the field.
- A per-request `thinking_budget_tokens` value overrides llama.cpp’s `--reasoning-budget` default; it is not bounded by that default. Total output and context limits still apply.
- Explicit budget fields, legacy `supportsThinkingTokenBudget` flags (including false), and per-level sampling overrides remain untouched. Pi merges sampling parameters last, so explicit request-body budget values win.
- Preserve Pi’s existing toggle. When llama.cpp explicitly reports `none`, expose it as Pi’s `off` and send `reasoning_effort: "none"` and `enable_thinking: false`. Do not infer off support from other effort names.

### Preserve explicit configuration

Pi 1.10.0 introduced native effort detection. When a model has Pi’s stock effort map and template kwargs, use them unchanged and add only the default budget field if none was configured. This includes copies carrying unrelated `models.json` overrides. Detect this on the model, not from a version string: a newer Pi can still have a stock fallback entry or cached metadata while a model is unloaded. Template flags such as `preserve_thinking` follow Pi’s defaults on this path.

The legacy discovery path still handles eligible stock entries without native efforts. Pi copies models with overrides, so an unrecognized catalog model can be enhanced without treating an explicit `reasoning: false` override as missing support. Custom thinking maps, formats, and template kwargs are not replaced.

### Bound discovery and discard stale results

- Discover at session start and model selection.
- Reapply before a prompt when the active model has been replaced with a fresh catalog entry. A loaded model that reports no supported efforts is retried after a short cooldown; unloaded results are not cached.
- Enhanced models use `chat-template`, so the candidate guard skips them. If reasoning discovery fetched props before a prompt, the first slot probe can reuse them for the same endpoint, model, and headers. The slot probe still checks loaded status and fetches fresh slot state.
- Use Pi’s resolved endpoint and credentials, including custom headers.
- Bound discovery with a three-second timeout; cancel on model changes or shutdown.
- Discard results if the active model changed while discovery was running.
- Warn once per model on discovery errors; leave its settings unchanged.

### Catalog refresh and active models on reload

On `session_start` with reason `reload`, refresh only the registered llama.cpp provider through Pi's model registry, with a three-second deadline. Pi handles authentication, offline catalog behavior, context-window calculation, and catalog persistence.

Pi 1.8.0 reloads extension modules and can re-register the provider, but retains the session manager and active model object. On reload shutdown, pass a one-shot, process-local weak handoff keyed by the session manager. Its source must be an exact untouched native catalog entry or a copy this extension made from one. The new runtime requires the same active object and an unchanged snapshot. Chat-template settings alone prove nothing. There is no model marker, transcript entry for provenance, or settings write. An upgrade from a version that lacks the handoff cannot identify an existing enhanced copy; reselect it to establish provenance.

Apply only an untouched entry in the refreshed registry for the same model, API and endpoint. Any `models.json` entry for the provider makes Pi's config compositor return a new copy of every model on each lookup, so object identity cannot mark untouched models. Compare both the model and the registry's entry with the native provider's original instead. A model's own override adds keys even when its values match, so those entries stay excluded; a registry error also blocks replacement. When offline or when provenance is uncertain, leave the active model alone. Use Pi's refreshed native effort map directly when available; otherwise discover efforts for eligible legacy entries before replacement. Restore the current thinking level against the final map, using Pi's clamp if a level disappeared. If Pi's native effort map disappears from the refreshed entry, keep the active model instead of probing again or applying the fallback map. Likewise, keep an already enhanced legacy model if discovery fails; an untouched stock model can use the refreshed stock entry. To apply new `models.json` overrides, reselect the model.

Recheck the active object and candidate after asynchronous discovery, cancel outstanding work at shutdown, and suppress overlapping catalog refreshes and events from our own replacements. Pi's public `setModel` awaits authentication and is not an atomic compare-and-set; there is no extension guard inside that call. Pi's registration-time refresh can supersede the extension's refresh without reporting an error. If the expected model is missing after an otherwise successful reload refresh, retry once within the same three-second deadline. If there's still no eligible entry, nothing is applied.

An explicit `model_select` still refreshes the llama.cpp catalog when the selected model is an untouched native entry. On same-ID reselection Pi skips the event, so reasoning discovery resumes before the next prompt. Once the native map is available, restore the configured preference if the active level still matches its stock fallback. A different effective level takes precedence.

The loader/runtime fixture changes context and native efforts, checks the active model and next serialized request, and covers unavailable effort discovery, an untouched stock model, an unowned copy, and both active and newly added `models.json` overrides. The fixture calls plain `session.reload()` so Pi's background provider registration can overlap the extension's refresh. Lifecycle tests cover stale selections and overlapping refresh. No live server was used.

## Code map

- `extensions/index.ts`: event wiring, reasoning discovery, cancellation, active-model replacement.
- `extensions/lib/catalog.ts`: recognising untouched catalog models, refreshing the catalog through Pi.
- `extensions/lib/reload.ts`: one-shot handoff of the active model across `/reload`.
- `extensions/lib/discovery.ts`: HTTP discovery, loaded-status guard, slot validation, endpoint paths.
- `extensions/lib/connection.ts`: shared resolution of Pi’s endpoint, credentials, and headers.
- `extensions/lib/slots.ts`: request pinning, lifecycle cleanup, footer state, `/slots` inspection.
- `extensions/lib/slot-leases.ts`: atomic cross-process slot ownership and dead-process reclamation.
- `extensions/lib/reasoning.ts`: pure eligibility checks, capability validation, model transformation.
- `extensions/lib/records.ts`: shared record guard for untrusted JSON; neither domain module depends on the other.
- `tests/lifecycle.test.mjs`: lifecycle, stale results, cancellation, headers, fallback.
- `tests/discovery.test.mjs`: loaded-status guard, URL prefixes, headers, HTTP failures.
- `tests/reasoning.test.mjs`: effort mapping, configuration preservation, capability validation.
- `tests/pi-integration.test.mjs`: actual Pi loader, built-in provider, selector, serializer, reload behavior.
- `tests/slots.test.mjs`: slot payloads, discovery validation, stale results, deadlines, cleanup, inspection.
- `tests/slot-leases.test.mjs`: independent-process allocation, conflicts, crashes, lock contention, rollback.
- `tests/slot-pi-integration.test.mjs`: real Pi session runtimes forwarding slots through the built-in provider.

## Development

```bash
npm ci
npm run check
npm test
npm run test:coverage
npm pack --dry-run
```

Coverage reports only extension source exercised by the unit suite, with no minimum threshold. Keep the Pi loader integration tests in `npm test`: Jiti and Node load different versions of the same source under one file URL, which makes Node's merged coverage inaccurate.

Try a checkout without changing Pi settings:

```bash
pi -e ./extensions/index.ts
```

Project setup follows `pi-minimal-footer`: TypeScript under `extensions/`, Node tests, strict type checking, explicit package files, and host-provided Pi packages as peer dependencies.

## Verification

- Module split (`catalog`, `reload`) and removal of the test-only candidate flag: typecheck and all 101 tests passed on Pi 1.5.2 through 1.12.0 on Node.js 26.15.0. Live requests on Pi 1.11.0 and 1.12.0 still carried the effort, budget and slot fields. A live `/reload` was not repeated after the split.
- Pi 1.12.0: its code diff from 1.11.0 does not touch the llama.cpp extension, serializer, extension loader or model runtime. Typecheck and all tests passed; a live TUI session covered effort selection and forwarding, slot pinning, `/slots` and `/reload`. CI covers each release from 1.5.2 through 1.12.0.
- `models.json` override regression: with only other llama.cpp models overridden, the active model lost its thinking budget and `/reload` and `/model` kept the old context size. Integration tests cover all three, plus a same-model override unrelated to reasoning. Typecheck and all 88 tests passed on Pi 1.5.2 through 1.12.0 on Node.js 26.15.0. A live llama.cpp router with `Qwen4-35B-A3B-UD-IQ4_XS` and Pi 1.11.0 and 1.12.0 received `thinking_budget_tokens: 16384` at `high`, with and without overrides for other models; before the fix, the overrides removed the field. Live `/reload` context changes were not tested.
- Effort-only templates: llama.cpp’s detector reports `minimal`, `low`, `medium`, `high`, and `max` for Inkling-2-Mini’s official template, without loading weights. Pi’s stock detector returns `reasoning: false` because the template lacks `enable_thinking`. The extension only promotes a non-reasoning model when the active and effective catalog entries both equal the native provider’s original. A model’s own override, including an explicit `reasoning: false`, adds keys and fails closed. The integration fixture verifies the selector, serialized effort, and explicit disable. All 62 tests passed on Pi 1.5.2 through 1.8.0 on Node.js 22.19.0 and 26.13.1. No GGUF or live generation was tested.
- Autoload regression: the router fixture serves an unloaded preset, transitions it to loaded on the first chat request, and exposes reasoning capabilities and slots afterward. The first request makes no model-specific `/props` or `/slots` probes and sends no native effort or slot/cache overrides. After a real Pi catalog refresh and model reselection, the next request sends native effort, budget, and slot/cache fields. All 61 tests passed on Pi 1.5.2, 1.6.0, 1.6.1, 1.7.0, and 1.8.0 with Node.js 22.19.0 and 26.13.1. No extra event subscription is needed for this path; no live autoload was tested.
- Pi 1.5.2, 1.6.0, 1.6.1, 1.7.0, and 1.8.0: typecheck and all 60 tests passed on Node.js 22.19.0 and 26.13.1. CI covers all five Pi releases; local installs pin 1.8.0. Integration tests exercise Pi’s real loader, provider, and serializer against a local HTTP fixture, not a live router.
- Pi 1.6.0: typecheck and all 60 tests passed on Node.js 22.19.0 and 26.10.0. The packed extension installed alongside Pi 1.6.0 with strict peer resolution. Integration tests used a local HTTP fixture, not a live router.
- Pi 1.5.2; Node.js 22.19.0 and 26.10.0.
- Test-audit patches: all 55 tests pass on both Node versions; typecheck and package dry-run pass. The timeout test records initial signal state and observed aborts, asserting outside production’s error-catching boundary. Discovery and coordination warnings use separate fixtures and exact warning assertions. In a temporary copy, two type-correct production mutations (passing an already-aborted discovery signal and silently swallowing a lease-acquisition error) each fail the relevant patched test. Production code is unchanged.
- Slot implementation: all 54 tests passed on both Node versions; `npm run check`, `npm pack --dry-run`, and `git diff --check` passed. Live single-slot inspection, independent-process multi-slot prefix reuse, and near-full unified-pool use verified as described above. This does not establish strict isolation from other clients or eviction.
- Node tests, including real Pi integration against a local HTTP fixture: default and custom effort budgets, off mode, output-limit clamping, and explicit budget overrides.
- Packed extension loaded through Pi’s loader.
- Read-only discovery against a running llama.cpp router with Qwen3.8-27B reported `low`, `medium`, and `xhigh`.
- Direct live router requests to Qwen3.8-27B with reasoning budgets 0 and 32 verified absent vs bounded reasoning content.
- Live llama.cpp router, Pi 1.8.0 and the checkout extension: `Qwen4-35B-A3B-UD-IQ4_XS` completed short prompts at all advertised efforts (`low`, `high`, `xhigh`) and at `off`. Pi sent budgets of 2,048 / 16,384 / 16,384 respectively; `off` sent `enable_thinking: false` without an effort or budget. All four requests sent `id_slot: 0` and `cache_prompt: true`. `/slots` showed three slots and identified the session’s lease after generation. The command registry contained `/slots` and the built-in `/llama`, but not `/llama-slots`. No model load states changed.

## Package discovery experiment

A fresh Pi session in a neutral temporary directory searched public sources with extensions, MCP, skills, context files, and session persistence disabled. Its prompt described the selector-and-budget problem without naming this package or exposing repository metadata. This was one discovery trial, not a ranking benchmark.

Initial queries, recorded before searching:

- `Pi coding agent package llama.cpp reasoning thinking token budget`
- `npm pi llama.cpp native reasoning efforts`
- `github pi extension llama.cpp thinking selector reasoning budget`

After web search hit challenge pages, it searched npm for `pi llama.cpp`, `keywords:pi-package llama`, and `pi reasoning`. It found `pi-llama-cpp` and `pi-reasoning-budget-selector`, but did not find this package or verify a complete native-effort-and-budget solution. Those candidate assessments are the worker’s findings, not an independent audit.

Independent registry checks confirmed that npm still served version 0.1.1 with the old description and only `pi-package`, `pi-extension`, `llama.cpp`, and `reasoning` keywords. This package was absent from the first 250 results for each of the three npm queries; this does not establish absence from all results.

The local description now names both native efforts and token budgets. Keep keywords focused and ordered by relevance: `llama.cpp`, `reasoning-effort`, `thinking-budget`, `reasoning`, `thinking`, `openai-api`, `pi-extension`, then the required gallery marker `pi-package`. The API keyword describes llama.cpp’s OpenAI-compatible endpoint, not a dependency on OpenAI’s hosted service. Avoid standalone budget/effort/token keywords and duplicate spellings. Publish the updated metadata and repeat a fresh blind trial before claiming improved discoverability.

## Code readability

Modules split by responsibility: `discovery` does network I/O, `reasoning` is pure model transformation, `catalog` and `reload` answer whether a model may be replaced, `slots` and `slot-leases` own pinning and its storage, and `index.ts` wires Pi events to them. Enhanced models fail the eligibility check because their format is `chat-template`. `isAutomaticCandidate()` judges only a model’s reasoning configuration; whether `reasoning: false` may be overridden depends on provenance, which the entry point checks. Discovery returns raw `/props`, so its name is `fetchLoadedModelProps()`, not an effort parser. `QWEN_THINKING_MAP` names the specific built-in configuration used to detect overrides.

The integration test keeps one real Pi session and local HTTP fixture, with named sequential subtests. Temporary budget/model/server mutations are reset by subtest cleanup. Unit and integration overlap covers different boundaries: isolated decisions versus the actual Pi loader/provider/serializer. Lifecycle tests use a registry that returns copies to mimic a `models.json` entry. Coverage from `npm run test:coverage` excludes the integration tests and appears to undercount `slot-leases.ts`, whose tests partly run in child processes and re-imported modules.

## README review corrections

- Keep exact thinking-budget values, serializer behavior, cache internals, and build-specific investigation here rather than in the README. The README retains actionable server flags, setup steps, and practical limits; the budget mapping and idle-cache failure evidence are documented above.
- Release 0.1.3 contained discovery-timeout code-quality changes without behavior changes. Its changelog now states only that there were no user-facing changes; the implementation notes belong here.

- Verified the usage command against pinned Pi 1.5.2: `handleThinkingCommand()` calls `showThinkingSelector()` when `/thinking` has no argument. README names the existing built-in command; no extension command or runtime behavior changed.
- Documented the all-or-nothing label check in `withReasoningEfforts()`: require `supports_reasoning_effort: true` and a nonempty list containing only Pi-supported effort labels. A mixed list such as `["low", "custom"]` rejects the enhancement, not just the custom entry. The native `none` value is recognized separately from positive efforts. Existing malformed-report tests cover this fallback.
- Removed the obsolete budget footer from `media/preview.png` with a bottom crop (1600×900 → 1600×800). Visually checked that the model/version caption and selector comparison remain intact. Removed the historical disclaimer from its README alt text; budget behavior is described in the text, not the image.

## Next evidence needed

- Repeat live effort and off-mode generation on `Qwen3.8-27B-Q4_K_M`; Qwen4 coverage is complete.

## Documentation boundary

- `README.md`: user setup, usage, and practical limitations.
- `CHANGELOG.md`: concise user-visible release changes only.
- `vision.md`: high-level goal, scope, design decisions, technical details, development, and verification.
- Keep developer notes and implementation history out of README and changelog.
