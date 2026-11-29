# Task: IRI-187 (IR-305) — Port ownership follows the served model

## Objective

A hand-started engine is credited to the setup that declares its model. A setup whose own process is gone is never "running" on someone else's engine.

Ticket: [IR-305](https://blastersystems.atlassian.net/browse/IR-305). Design: `tasks/research-setup-port-ownership-by-model.md` §B, ADR-0027.

## Acceptance criteria

- [x] Shared rule `pickPortEngineOwner` in `@irori/core` (exact > substring > most recent start; never-started rows may adopt; unknown model → IR-155), with unit tests.
- [x] Hub: `evaluateHealth`, poll truth and start use it. Only driver truth stops a row: a dead driver plus another model gives `stopped` with a note; the health watcher only flags `foreign`; the IR-151 daemonized case is kept. Adoption records `lastStartedAt`; Start acts on the probe only when its last pass is under 15 s old.
- [x] Agent: the probe clears its model at every detection and when the engine goes away (it used to report the previous engine's model for a token-protected successor).
- [x] Web: running-engines labels and `ownsProbePort` follow the probe model; an undeclared model is listed as unmanaged.
- [x] The user's scenario (GLM killed, DeepSeek started by hand) is covered in `setups.test.ts`.

## Limitations

- A running setup whose engine's model cannot be read stays `running`/`foreign` (ADR-0027 decision 2).
- Near-identical model ids fall back to start order.

## Validation evidence

Same run as IRI-186.

## Review

PR #167.
