# pi-llama-reasoning

<p>
  <a href="https://www.npmjs.com/package/pi-llama-reasoning"><img src="https://img.shields.io/npm/v/pi-llama-reasoning" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/pi-llama-reasoning"><img src="https://img.shields.io/npm/dt/pi-llama-reasoning" alt="npm downloads"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="license"></a>
  <a href="https://github.com/Ryu-CZ/pi-llama-reasoning/actions/workflows/compat.yml"><img src="https://github.com/Ryu-CZ/pi-llama-reasoning/actions/workflows/compat.yml/badge.svg?branch=main" alt="Pi compatibility"></a>
  <a href="https://pi.dev/packages/pi-llama-reasoning"><img src="https://img.shields.io/badge/pi-package-1a1a2e" alt="pi package"></a>
</p>

Extends [Pi](https://pi.dev)’s **built-in llama.cpp client** with native reasoning controls and automatic session slot pinning. Keep using Pi’s `/login`, `/llama`, `/model`, and `/thinking`; there’s no separate provider or model manager.

![Pi 1.5.2 with and without the extension: discover and select native reasoning levels; keep agents A and B on separate slots to support cache reuse. The unpinned example shows B displacing A’s cached context while another slot is unused. Pinning does not guarantee cache retention.](https://raw.githubusercontent.com/Ryu-CZ/pi-llama-reasoning/main/media/readme-preview.png)

## How it works

![Pi integration flow: the built-in llama.cpp client manages models and streams chat; the extension reads model capabilities and slot state, then supplies reasoning options and slot assignments.](https://raw.githubusercontent.com/Ryu-CZ/pi-llama-reasoning/main/media/integration-flow-lr-dark.png)

Pi’s built-in client still handles login, model management, and generation. The extension discovers supported levels for the loaded model and pins sessions to separate slots when available.

## Install

Supports Pi **1.5.2 through 1.12.0**. Requires Node.js **22.19.0+**.

```bash
pi install npm:pi-llama-reasoning
```

Restart Pi after installing.

## Use

1. Connect to your llama.cpp router with `/login llama.cpp` if you haven’t already.
2. Load a model through `/llama`, then select it through `/model`.
3. Run `/thinking` and choose a level the model supports, such as `low` or `medium`.

When Pi already provides native effort levels (Pi 1.10.0 and newer), the extension uses Pi’s levels and template settings instead of rediscovering them. Native efforts use Pi’s thinking token budgets. Explicit reasoning, budget, sampling, slot, and cache settings are preserved. Thinking tokens still count toward the model’s output and context limits.

## Sharing a model between agents

Slots help sessions reuse cached conversation history across turns. Pi sessions get separate slots automatically when the server has slots available.

### Inspect Slots

Run `/slots` to inspect slots, busy/idle state, counters, and local session assignments. The footer shows your slot or why it has no assignment.

Example output. A `?` means the server did not report that counter.

```text
qwen
├─ Slot 0: idle
│  ├─ context 8192; prompt 23; processed 0; cached 0
│  └─ lease: this session (PID 24180)
└─ Slot 1: busy
   ├─ context ?; prompt ?; processed ?; cached ?
   └─ lease: no local lease
Snapshot only. Counters are not total KV memory usage; local leases do not identify external clients.
```

### Hide the Footer

To hide the slot status, add this to your Pi settings and restart Pi. Slot pinning, `/slots`, and warning notifications stay available.

```json
{
  "piLlamaReasoning": {
    "slotStatus": false
  }
}
```

### Server Setup

Enable slot inspection on your llama.cpp server and give it enough slots for your sessions. This tested setup provides three:

```text
--slots --parallel 3 --kv-unified --no-cache-idle-slots
```

Pass these flags to the **llama.cpp server**. The three slots share one context pool. See the [tested setup](https://github.com/Ryu-CZ/pi-llama-reasoning/blob/main/vision.md#live-multi-slot-setup-and-verification) for details.

- Coordination is local: sessions must share a machine, local cache, server, and model.
- If no slot is available or inspection fails, requests continue without an assignment and Pi shows a warning.
- Pinning supports cache reuse, not guaranteed retention. Other clients, server settings, memory pressure, or model reloads can still force reprocessing.

## Limits

- Reasoning levels appear only for loaded models whose server reports supported level names. This includes effort-only templates such as Inkling-2-Mini when using Pi’s unmodified built-in model entry.
- If discovery fails or the reported levels are unsupported, Pi keeps its usual behavior.
- After changing the context size on your router, run `/reload`. It can update the active built-in llama.cpp model without reselection and keeps your selected thinking level if it’s still available. If Pi can’t verify the active model or its updated settings, the active model stays as-is. Reselect it with `/model` to use the refreshed catalog entry, including any `models.json` changes.

See [vision.md](https://github.com/Ryu-CZ/pi-llama-reasoning/blob/main/vision.md) for design, implementation, and development notes.
