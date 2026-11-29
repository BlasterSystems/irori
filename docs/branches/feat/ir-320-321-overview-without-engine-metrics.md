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

### IR-321: captured requests stand in for missing engine metrics

- A detected engine with no metrics shows Decode and TTFT p95 from the capture proxy's requests on its head node and model over the last hour. The Decode tile says "captured · last 1h" and the note names the source.
- Queue, KV cache and prefill stay empty: the proxy cannot see inside the engine.
- Token stats shows captured fleet totals (generated, prompt, cached, cost) while the token ledger has no tokens in range. Its chip reads "captured · proxy requests · last <window>". Captured totals carry no "vs prev." deltas.
- Version 0.9.0 (MINOR: IR-321 is a feature; IR-320 rides along as a fix).

## Business rules and constraints

- "Publishes metrics" means the probe read at least one engine metric. An idle engine with metrics reports zeros, so it counts.
- An engine no setup owns becomes a card only once detected, so it never shows STARTING.
- The probe always wins: an engine that reports any metric gets no captured values, so the two sources are never mixed on one card.
- The backend label decides from the probe's own reading, so captured values cannot turn "openai-compatible" back into "vllm".
- Token stats never adds captured totals to the ledger. Engines with counters are often also behind the capture proxy, so adding both would count their tokens twice.
- The usage API offers 1h, 24h, 7d, 30d, 90d. The Overview's 30m reads the last 1h and 4h reads the last 24h; the chip names the window actually used.

## Edge cases handled

- A running setup whose engine has not answered the probe yet still shows STARTING (weights loading).
- A metrics-less engine on a node that went offline shows OFFLINE and no note.
- A failed captured-usage fetch keeps the last values; with none yet, the card looks as it did before this branch.
- A hero that leaves the page drops its captured values on the next refresh.
- An engine that swaps models never shows the old model's captured values.
- Captured requests with no timing data leave the tiles empty and do not claim to fill them.
- After a range change, captured totals for the old range are never shown under the new range's label.
- Overlapping refreshes: only the newest writes.

## Known limitations

- In a fleet where some engines publish token counters and others do not, Token stats shows only the ledger, which misses the metrics-less engines.
- The hero matches captured requests by head node and the model id the probe reads from `/v1/models`. Captured buckets keep the model name the client sent. A client that names the model differently (a path, another alias) is not counted, and the card shows only "no engine metrics". A full fix needs the usage buckets to carry the setup or port (server work).
- The usage API aligns its window to the hour, so "last 1h" covers between one and two hours of requests.
- The hero chart is drawn from probe history by node and port, so a metrics-less engine shows an empty chart, or another engine's past decode peak on the same port.

## Integration impact

None. Web only; no API, schema, hub or agent change. The Overview now also reads `GET /api/v1/usage/overview`, which the Usage pages already use. The agent's version moves to 0.9.0 with the lockstep bump, though its code is unchanged.

## Out of scope and follow-ups

- A probe field that names the fallback detection explicitly. The web infers it today.

## Verification

- `IRORI_TEST_DATABASE_URL=… pnpm test` (Postgres 17 in Docker): every package passed, database tests included. core 179, proxy 24, db 16, web 674, agent 450, server 605.
- `pnpm build`: exit 0.
- After the review fixes, `apps/web`: `vue-tsc` clean, `vitest run` 75 files / 679 tests passed, `vite build` passed.
- Live check: this branch's web against the dev hub with the DeepSeek setup serving, 30m range. Hero: "openai-compatible :8081", Decode 102 tok/s "captured · last 1h", TTFT p95 518 ms, no STARTING chip, note shown. Token stats: "captured · proxy requests · last 1h", 3.0M tokens, cache hit 98.7%.
- Security check: PASS. Independent adversarial review: PASS WITH FINDINGS, no BLOCK. Three SHOULD-FIX items and one NIT fixed with regression tests; two recorded above as known limitations.

## Changelog

- IR-321: metrics-less engines show captured Decode and TTFT p95; Token stats falls back to captured totals; version 0.9.0.
- IR-320: the Overview chip follows the setup's status; metrics-less engines say so and are not labelled vllm.
