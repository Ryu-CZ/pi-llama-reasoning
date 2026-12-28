# pi-llama-reasoning

<p>
  <a href="https://www.npmjs.com/package/pi-llama-reasoning"><img src="https://img.shields.io/npm/v/pi-llama-reasoning" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/pi-llama-reasoning"><img src="https://img.shields.io/npm/dt/pi-llama-reasoning" alt="npm downloads"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="license"></a>
  <a href="https://github.com/Ryu-CZ/pi-llama-reasoning/actions/workflows/compat.yml"><img src="https://github.com/Ryu-CZ/pi-llama-reasoning/actions/workflows/compat.yml/badge.svg?branch=main" alt="Pi compatibility"></a>
  <a href="https://pi.dev/packages/pi-llama-reasoning"><img src="https://img.shields.io/badge/pi-package-1a1a2e" alt="pi package"></a>
</p>

Fills gaps in [Pi](https://pi.dev)’s **built-in llama.cpp client**:

- **Reasoning:** choose the levels your model supports, with Pi’s thinking token budgets. Pi 1.10+ finds the levels itself; on older versions the extension does.
- **Slots:** each Pi session gets its own server slot when one is free, so agents are less likely to overwrite each other’s cache.

You keep using `/login`, `/llama`, `/model`, and `/thinking`. There’s no separate provider or model manager.

![Comparison on Pi 1.5.2: without the extension, fewer reasoning levels and one agent displacing another’s cache; with it, the model’s levels and a separate slot per agent.](https://raw.githubusercontent.com/Ryu-CZ/pi-llama-reasoning/main/media/readme-preview.png)

## How it works

![Pi integration flow: the built-in llama.cpp client manages models and streams chat; the extension reads model capabilities and slot state, then supplies reasoning options and slot assignments.](https://raw.githubusercontent.com/Ryu-CZ/pi-llama-reasoning/main/media/integration-flow-lr-dark.png)

## Install

Requires Pi **1.5.2 through 1.12.0** and Node.js **22.19.0+**.

```bash
pi install npm:pi-llama-reasoning
```

Restart Pi after installing.

## Use

1. Connect to your llama.cpp router with `/login llama.cpp`.
2. Load a model with `/llama`, then select it with `/model`.
3. Pick a level with `/thinking`.

Your own reasoning, budget, sampling, slot, and cache settings take priority. Thinking tokens count toward the model’s output and context limits.

## Slots

Start your **llama.cpp server** with slot inspection and a slot per session. This tested setup provides three, sharing one context pool:

```text
--slots --parallel 3 --kv-unified --no-cache-idle-slots
```

The footer shows your slot, or why you don’t have one. `/slots` lists every slot, whether it’s busy, and which local session holds it.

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

To hide the footer status, add this to your Pi settings and restart Pi:

```json
{
  "piLlamaReasoning": {
    "slotStatus": false
  }
}
```

## Limits

- Reasoning levels appear only if the server reports level names Pi recognizes. Otherwise Pi behaves as usual.
- Slots are coordinated only between sessions on the same machine using the same cache directory, server, and model.
- Without a free slot, requests still run and Pi shows a warning.
- A slot doesn’t guarantee cache reuse: other clients, memory pressure, or a model reload can force reprocessing.
- After changing the context size on the server, run `/reload`. If the active model doesn’t update, reselect it with `/model`.

Developing the extension? See [vision.md](https://github.com/Ryu-CZ/pi-llama-reasoning/blob/main/vision.md).
