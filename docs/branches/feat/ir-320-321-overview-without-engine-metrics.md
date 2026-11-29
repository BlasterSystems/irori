# Branch: feat/ir-320-321-overview-without-engine-metrics

## Business context

On 2026-11-29 the owner served `DeepSeek-4.1-Flash-1017` on DGX-1 through Irori. The recipe's front-end has no metrics endpoint: only `/health`, `/v1/models` and `/v1/chat/completions`. The Overview read STARTING for minutes while the model was serving, every tile stayed empty, and the card called the engine "vllm".

This branch carries two stories, one commit per ticket: IR-320 (the card states the setup's real status) and IR-321 (the card and Token stats use the requests Irori's capture proxy already records). Task files: `tasks/IR-320-overview-hero-state.md`, `tasks/IR-321-overview-captured-usage.md`.

## What changed

### IR-320: the card states the setup's real status

- The STARTING chip follows the owning setup: it shows while the setup is starting, or while it is running and the engine is not yet detected. Before, it showed whenever decode speed was empty, which for an engine without metrics is forever.
- A detected engine that publishes no metrics says so once at the bottom of the card: "no engine metrics".
- Such an engine is labelled "openai-compatible" instead of "vllm". The probe names any OpenAI-compatible server "vllm" as its last resort; a real vLLM always reports gauges.
- OFFLINE for a stale probe is unchanged and still wins.

## Business rules and constraints

- "Publishes metrics" means the probe read at least one engine metric. An idle engine with metrics reports zeros, so it counts.
- An engine no setup owns becomes a card only once detected, so it never shows STARTING.

## Edge cases handled

- A running setup whose engine has not answered the probe yet still shows STARTING (weights loading).
- A metrics-less engine on a node that went offline shows OFFLINE and no note.

## Integration impact

None. Web only; no API, schema, hub or agent change.

## Out of scope and follow-ups

- A probe field that names the fallback detection explicitly. The web infers it today.

## Verification

- `npx vitest run` in `apps/web`: 74 files, 659 tests passed, including `test/overview-hero-state-ir320.test.ts` (15 tests).
- `vue-tsc -p tsconfig.json --noEmit` in `apps/web`: no errors.

## Changelog

- IR-320: the Overview chip follows the setup's status; metrics-less engines say so and are not labelled vllm.
