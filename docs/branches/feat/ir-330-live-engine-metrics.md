# Branch: feat/ir-330-live-engine-metrics

## Business context

The owner serves DS4.1 on DGX-1 from the `piresbruno/pico-dgx-ds4` fork. The fork now publishes a 13-series `tensorfold:` Prometheus endpoint on the engine's loopback port. Irori already probed every 2 s and already forwarded every probe over SSE, but the `dsgb10` applier read the old `dsgb10_*` names, so the Overview showed "no engine metrics" and a misleading captured fallback chart.

This branch carries epic IR-330 (stories IR-331–IR-334): read the deployed contract, label mean TTFT honestly, and give the hero a 60 s now chart. Research: `tasks/research-engine-metrics-realtime-chart.md`.

## What changed

### IR-333: read the deployed `tensorfold:` metrics

- `applyDsgb10Metrics` reads the 13 live series: gate running/waiting, generation/prompt/cached counters, prefill/queue/decode summaries, mean TTFT, TPOT, and the in-flight context gauges.
- Decode is the 2 s `generation_tokens_total` delta (includes in-flight). Prefill is `Δ(prompt−cached)/Δprefill_seconds_sum`, with a prompt-rate fallback when the summary is absent.
- Mean TTFT, engine wait, decode time and TPOT are cumulative sum/count means over completed requests. TPOT count/sum is the completed decode rate.
- `queueSource="gate"`, `queueWaitMs`, `decodeMs`, `contextTokens`, `maxContextTokens`, `tpotMs`, `completedDecodeTps` ride `engineMeta`.
- A 401 `/v1/models` engine is classified `dsgb10` from its `tensorfold:*` metrics, not `vllm`.
- KV-pool usage, slots and p95 histograms are not published; those fields stay null.

### IR-332: mean TTFT and honest labels

- `ttftMeanMs` is part of the snapshot contract; the hero and the NodeDetail panel label it "TTFT mean" and never write it into `ttftP95Ms`.
- The queue sub-label says "gate" and names the engine wait when present.
- KV cache stays `—`; the context gauges are context, not KV.
- ADR-0029 and the API/CONFIGURATION docs describe the deployed `tensorfold:` contract.

### IR-331: 60 s now chart

- `Rings.recentLlm(nodeId, sinceMs)` reads the existing 900-entry in-memory ring.
- `GET /api/v1/nodes/:id/llm/recent?windowSec=60` returns the last 5–300 s, oldest first.
- The web keeps a 60-entry per-node ring, seeded from that route and appended by every 2 s `llm` SSE frame.
- The hero chart uses the ring when the engine reports metrics: labelled y (tok/s), `HH:MM:SS` x, legend and a "last 60 s · engine · 2 s samples" source line. A shared scale makes the y axis truthful. Metrics-less engines keep the history/captured fallback.

### IR-334: TPOT, context and compatibility

- The live TPOT summary is read when present; a 12-series build without it leaves the fields null.
- Context gauges are shown in the engine meta, never as KV.
- Version 0.11.0 (MINOR: live engine metrics and the now chart).

## Business rules and constraints

- Null means "the engine does not publish it", never zero. KV, slots and p95 stay null.
- One source per tile: engine > proxy live > captured. The captured fallback remains for metrics-less engines.
- Mean and p95 are different contracts; the label follows the source.
- `generation_tokens_total` includes in-flight and suppressed tokens; do not divide it by completed decode seconds. The completed rate comes from TPOT.
- Gate running/waiting is front-end admission, not the engine scheduler; engine wait is `request_queue_seconds`.
- The hub has no application auth (LAN trust); the new route follows the existing `/llm` pattern and returns only in-memory probe snapshots.
- The recent ring is ephemeral; durable history remains `/llm/history`.

## Edge cases handled

- Counter reset: `sample()` returns a null rate and re-baselines; the ledger also treats a decrease as a restart.
- First probe after a restart: decode/prefill seed at 0 for one cadence, then report real deltas.
- A 95 % cached turn does not inflate prefill.
- A 12-series build (no TPOT) still reports every other field.
- A server restart or page reload: the server ring seeds the chart; a missing ring leaves the SSE stream to fill it.
- The 60 s window is measured against the newest probe's server time, so a skewed browser clock cannot empty the chart.
- Fewer than two live points: the chart falls back to history/captured, and the source line names that source.
- An old hub without `/llm/recent`: the fetch is caught; the SSE ring still fills.
- Metrics-less engines keep the captured/live fallback and their "no engine metrics" note.

## Integration impact

- Agent → hub: `LlmPortSnapshot` gains `ttftMeanMs`; the agent also sends the richer `engineMeta`. Hub-first is safer, but an old hub's zod parse strips the new field and the web reads it as null.
- Hub → web: new `GET /api/v1/nodes/:id/llm/recent`; the `llm` SSE already carries every probe.
- No database migration, no new persisted data, no auth change.

## Out of scope and follow-ups

- Engine-side KV/slots/histogram series; the engine does not publish them.
- Upstream merge of `Picom-code` #39/#49; the fork is the deployed contract.
- A long-range TTFT-mean/context history rollup; the live tile uses the probe.

## Verification

- Focused: agent `llm-probe.test.ts` 30 passed; web hero/live/llm-data tests 59 passed; server rings 6 passed.
- Full: `pnpm test` — core 179, web 700, agent 454, server 394 (DB tests skipped without `IRORI_TEST_DATABASE_URL`), proxy 36, db 8.
- `pnpm typecheck`: all six packages passed (build + typecheck).
- `.agentic/bin/docs-check`: no gaps.
- `.agentic/bin/validate`: blocked by the pre-existing `docs/PLATFORM_SUPPORT.md` working-tree change, not by this branch.
- Security check: PASS (no CRITICAL).
- Adversarial review: pending at commit time; the verdict and any fixes are recorded in the PR.

## Changelog

- IR-330 (IR-331–IR-334): live DS4.1 `tensorfold:` metrics, mean TTFT, 60 s now chart, TPOT/context meta; version 0.11.0.
