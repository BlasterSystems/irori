# Task: Overview shows a setup's real status when its engine has no metrics

Ticket: [IR-320](https://blastersystems.atlassian.net/browse/IR-320). Sprint: IR Sprint 6.

## Objective

The Overview hero card's STARTING chip says what the setup is doing, not whether the probe has a decode speed. An engine that publishes no metrics is shown as running, says so once, and is not labelled "vllm".

## Product manager summary

- **One-liner:** A running model never shows STARTING just because its engine publishes no metrics.
- **User value:** The operator can trust the Overview at a glance; on 2026-11-29 `DeepSeek-4.1-Flash-1017` read STARTING for minutes while it was serving.
- **Business impact:** Fewer false "is it up?" checks on the node.
- **Success metric:** With the DeepSeek setup running, the Overview shows no STARTING chip and a "no engine metrics" note.
- **Dependencies & constraints:** None. Web only.

## Acceptance criteria

- [ ] The chip follows the owning setup: STARTING while the setup is `starting`, or while it is `running` and the probe has not yet detected the engine.
- [ ] A running setup whose detected engine reports no metrics shows no STARTING chip, and the card says "no engine metrics" once.
- [ ] A probe-detected engine with no setup shows no STARTING chip (it is detected by definition).
- [ ] OFFLINE for a stale probe is unchanged and takes precedence.
- [ ] An engine detected only as OpenAI-compatible (the probe's fallback "vllm" with no metrics) is labelled "openai-compatible", not "vllm".
- [ ] Unit tests cover: starting setup, running setup before detection, running setup without metrics, running setup with metrics, unmanaged engine, stale probe, backend label.

## Scope

### Included

- `apps/web/src/overview.ts`: pure helpers `engineReportsMetrics`, `heroStateView`, `heroBackendLabel`, `heroMetricsNote`.
- `apps/web/src/components/OverviewView.vue`: carry setup status, detection and metric presence on each hero; use the helpers.

### Excluded

- A probe field that names the fallback detection (the web infers it: a real vLLM always reports gauges).
- Captured-usage values on the card (IR-321).

## Implementation plan

### Files to modify or create

- `apps/web/src/overview.ts` - helpers and their types.
- `apps/web/src/components/OverviewView.vue` - `HeroProcess` gains `setupStatus`, `detected`, `engineMetrics`; template uses the helpers.
- `apps/web/test/overview-hero-state-ir320.test.ts` - unit tests.

### Key changes

- `heroStateView({ stale, setupStatus, detected })`: OFFLINE when stale; "starting" when the setup is starting or the engine is not detected; otherwise null.
- `engineReportsMetrics(hero)`: any probe metric non-null.
- `heroBackendLabel(hero, detected, engineMetrics)`: "openai-compatible" for a detected metrics-less "vllm".

### Test approach

- Vitest unit tests on the pure helpers, in the node environment like the other Overview tests.

## Plan

- [x] Run the confidence-check readiness gate
- [x] Understand requirements and inspect relevant code
- [x] Confirm architecture impact
- [ ] Implement the smallest complete change
- [ ] Add or update tests
- [ ] Update documentation
- [ ] Run validation

## Readiness (confidence-check)

- Requirements: clear (ticket criteria, observed on the live hub).
- Blast radius: Overview hero head only. No API, schema, hub or agent change.
- Security and data isolation: none; display logic over data the page already holds.
- Rollback: revert the commit.
- Result: ready.

## Architecture impact

- **ADR required:** No
- **Relevant ADRs:** None
- **Proposed ADR:** None

## Deployment

- **Deploy-affecting:** No (web bundle only, served by the hub)
- **Artifact invariant:** None
- **Functional probe:** Overview with the DeepSeek setup running shows no STARTING chip.
- **Rollback:** Revert the commit.

## Validation evidence

- Configuration validation: process-check PASS.
- Tests: full `pnpm test` with the database passed in every package; `apps/web` 679 tests after the review fixes, including `test/overview-hero-state-ir320.test.ts`.
- Build: `pnpm build` exit 0.
- Documentation check: no gaps (`CHANGELOG.md` 0.9.0, `docs/CONFIGURATION.md`).
- Live check (2026-11-29): the DeepSeek hero on the dev hub shows no STARTING chip, "openai-compatible", and the no-metrics note.

## Review

- Correctness: chip precedence OFFLINE > starting (setup starting or engine undetected) > none, verified by the independent review.
- Security (security-check result): PASS; display logic only.
- Data isolation and authorization: unchanged.
- Compatibility and migrations: none.
- Tests: helper tests plus a regression for the label after captured values fill the card (found in the live check, fixed in the IR-321 commit).
- Documentation and ADRs: no ADR needed.
- Adversarial review (`quality-review` verdict; fresh context or self-review): fresh read-only context, PASS WITH FINDINGS; every IR-320 claim survived.
- Residual risks: the "openai-compatible" label is inferred in the web (a real vLLM always reports gauges), not reported by the probe.

## Completion summary

- **Technical decisions:** The chip keys on the setup's status and probe detection, never on decode speed.
- **Known limitations:** Backend detection by fallback is inferred, not a probe field.
- **Deployment notes:** Web bundle only; ships in 0.9.0 with IR-321.
- **Follow-ups:** An explicit probe field for fallback detection, if the inference ever misfires.
