# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.4.5] - 2026-12-28

### Changed

- Support Pi 1.12.0.

### Fixed

- Keep thinking budgets when `models.json` customizes llama.cpp models without changing their effort levels.
- Keep `/reload` and `/model` context-size updates when `models.json` overrides a different model.
- Recover slot pinning after `/reload` when the old slot couldn’t be released in time.

## [0.4.4] - 2026-12-23

### Changed

- Use Pi’s built-in llama.cpp thinking controls when available, without querying the server twice for effort levels. Older Pi versions still get those controls from the extension.

### Fixed

- Support Pi through 1.11.0: send thinking budgets and keep the active model’s thinking levels if `/reload` can’t refresh them.

## [0.4.3] - 2026-12-23

### Fixed

- `/reload` can update the active llama.cpp model’s context size and available thinking levels without reselecting it. It keeps your model overrides and your selected thinking level when that level is still available.

## [0.4.2] - 2026-12-09

### Fixed

- Keep native `/thinking` levels available when llama.cpp reports an `off` option, and send it when selected.
- Use your configured thinking level once native levels are discovered, rather than keeping Pi’s initial fallback level.
- Keep a request’s slot assigned until it finishes, even if you switch models in the meantime.
- Retry slot cleanup if a temporary lock prevents releasing the slot on reload or shutdown.
- Reduce discovery requests before prompts, including on models that don’t report native thinking levels.

## [0.4.1] - 2026-12-07

### Fixed

- `/reload` now refreshes the llama.cpp model list, and `/model` picks up context-size changes when you select a built-in llama.cpp model.

## [0.4.0] - 2026-12-04

### Changed

- Make slot status messages configurable via `slotStatus` config.
- Set `slotStatus` to `false` to hide the slot status from the footer.

## [0.3.3] - 2026-12-04

### Changed

- Rename `/llama-slots` to `/slots` so it no longer collides with the built-in `/llama` command in autocomplete.

## [0.3.2] - 2026-12-03

No user-facing changes.

## [0.3.1] - 2026-12-03

### Fixed

- Avoid a slot-pinning startup race when multiple Pi sessions initialize the lease database at once.

## [0.3.0] - 2026-12-03

### Added

- Show native effort levels for templates such as Inkling-2-Mini without changing Qwen’s thinking controls.

### Fixed

- Allow installation alongside Pi 1.6.1 through 1.8.0.

## [0.2.3] - 2026-11-21

### Added

- Show Pi compatibility check status in the README.

### Fixed

- Allow installation alongside Pi 1.6.0.

## [0.2.2] - 2026-11-18

### Changed

- Show `/llama-slots` as a tree of slots, counters, and session assignments.

### Fixed

- Update pi.dev preview metadata and search keywords to cover reasoning efforts and slot pinning.
- Clarify README setup, usage, and cache-reuse limits with updated visual previews.

## [0.2.1] - 2026-11-17

### Added

- Let other extensions turn automatic slot management off or on while Pi is idle, without disabling reasoning support.

## [0.2.0] - 2026-11-16

### Added

- Automatically keep Pi sessions on separate llama.cpp slots when available to reduce repeated conversation processing.
- See busy slots and session assignments with `/llama-slots`.

## [0.1.3] - 2026-11-16

No user-facing changes.

## [0.1.2] - 2026-11-14

### Fixed

- Send Pi’s thinking token budget with each native llama.cpp effort, respecting custom budgets and explicit overrides.
- Clarify README usage and discovery limits, correct the budget preview, and make the flow diagram display on the Pi package index.
- Clarify the package description and search keywords.

## [0.1.1] - 2026-11-13

### Added

- README information-flow diagram and a link to implementation details.

### Fixed

- Make README setup instructions easier to find and correct the MIT license badge.

## [0.1.0] - 2026-11-13

### Added

- Show loaded models’ native llama.cpp efforts in Pi’s thinking selector.
- Send the selected effort without changing token budgets or replacing the built-in provider.
- Visual README guide comparing Pi’s default controls with native effort selection.

### Fixed

- Correct refresh guidance: restart Pi after template capabilities change; `/reload` retains the active model’s efforts.

[Unreleased]: https://github.com/Ryu-CZ/pi-llama-reasoning/compare/v0.4.5...HEAD
[0.4.5]: https://github.com/Ryu-CZ/pi-llama-reasoning/compare/v0.4.4...v0.4.5
[0.4.4]: https://github.com/Ryu-CZ/pi-llama-reasoning/compare/v0.4.3...v0.4.4
[0.4.3]: https://github.com/Ryu-CZ/pi-llama-reasoning/compare/v0.4.2...v0.4.3
[0.4.2]: https://github.com/Ryu-CZ/pi-llama-reasoning/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/Ryu-CZ/pi-llama-reasoning/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/Ryu-CZ/pi-llama-reasoning/compare/v0.3.3...v0.4.0
[0.3.3]: https://github.com/Ryu-CZ/pi-llama-reasoning/compare/v0.3.2...v0.3.3
[0.3.2]: https://github.com/Ryu-CZ/pi-llama-reasoning/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/Ryu-CZ/pi-llama-reasoning/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/Ryu-CZ/pi-llama-reasoning/compare/v0.2.3...v0.3.0
[0.2.3]: https://github.com/Ryu-CZ/pi-llama-reasoning/compare/v0.2.2...v0.2.3
[0.2.2]: https://github.com/Ryu-CZ/pi-llama-reasoning/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/Ryu-CZ/pi-llama-reasoning/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/Ryu-CZ/pi-llama-reasoning/compare/v0.1.3...v0.2.0
[0.1.3]: https://github.com/Ryu-CZ/pi-llama-reasoning/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/Ryu-CZ/pi-llama-reasoning/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/Ryu-CZ/pi-llama-reasoning/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/Ryu-CZ/pi-llama-reasoning/releases/tag/v0.1.0
