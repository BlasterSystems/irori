# ADR-0029: Engine metrics source hierarchy and the dsgb10 stats contract

- **Status:** Proposed
- **Date:** 2026-11-30
- **Decision owners:** Not assigned
- **Scope:** LLM probe (`apps/agent`), capture proxy (`packages/proxy`), SSE contracts (`packages/core`), Overview hero (`apps/web`), external engine contract (`Picom-code/pico-dgx-ds4`)
- **Tags:** telemetry, probe, capture, sse, overview, engine, dsgb10
- **Supersedes:** None
- **Superseded by:** None

## Context

The Overview serving hero must show decode, prefill, queue and TTFT for whatever engine answers a probed port. Engines that publish metrics (vLLM, TensorFold, SGLang, q27, ds4, …) are covered by the per-backend probe appliers (IRI-004). At the time of the original decision the DeepSeek-V4.1-Flash deployment (`dsgb10` + `dsfront`, `Picom-code/pico-dgx-ds4`) published no metrics surface — its HTTP API was exactly `/health`, `/v1/models` and `/v1/chat/completions` — so every probe field was null and IR-320/321 substituted captured-request values from a 1 h bucket window, refreshed on the 60 s card timer. The deployed fork (an operator fork of `Picom-code/pico-dgx-ds4`, main `bcab037`: upstream #39 + #49 + #2) now publishes a 13-series `tensorfold:` Prometheus endpoint on the same loopback port. The probe reads it; the probe ring backs the hero chart's 30 m tier (revised 2026-11-30, IR-335 — the chart follows the menu range). KV-pool usage, slots and latency histograms are still not published.

The capture proxy already sees every request and every streamed token on the node, in the agent process, and the engine logs per-request timings only to stdout that never reaches the hub (the recipe daemonizes the engine).

## Decision drivers

- The card must be live (seconds, not minutes) for the metrics-less engine.
- No invented values: anything the engine does not publish stays null (the probe contract).
- One decode semantic per tile, stated on the card: endpoint aggregate vs per stream.
- No engine cooperation may be required for the live tier; engine truth (KV cache, true queue depth) requires the engine's own counters.
- The `llm` frame is persisted and rolled up; a 2 s live block must not enter that pipeline.

## Considered options

### Option 1 — Parse the engine's stdout log line (`serve: req … prefill X ms (Y tok/s) …`)

Exact numbers, but the lines never reach the hub (daemonized engine, no captured stdout), and the format is version-coupled to the engine. Rejected as a metrics contract; the log remains an operator surface.

### Option 2 — Probe-issued inference requests to measure rates

Burns GPU and perturbs the workload; violates the probe's read-only contract. Rejected.

### Option 3 — DB-only rolling window (shorter usage flush)

Bounded by the 30 s capture flush and by Postgres round-trips; fine for labels and history, not for "now". Kept as the durable tier (IR-323), not the realtime one.

### Option 4 — Proxy-derived live block on an ephemeral frame (selected)

`CaptureProxy.liveStats(windowMs)` (IR-325) computes in-flight requests plus a bounded rolling window: per-stream and aggregate decode, TTFT p50/p95, uncontended prefill estimate, requests/errors. The agent merges it per probed loopback port and ships an ephemeral `llm-live` SSE frame at the probe cadence (IR-326) — never persisted, never rolled up, excluded from the feed ring and journal (the `net-rates` rule of ADR-0021).

### Option 5 — Engine-published `/metrics` (selected for engine truth)

dsfront publishes the `tensorfold:` family (contract below). Irori's `dsgb10` applier reads it with the same null-when-absent rule as every other backend. The gate running/waiting gauges are front-end admission, not the engine scheduler; KV-pool usage and slots are not published.

## Decision

1. **Source hierarchy:** engine metrics > proxy live block > captured history. A tile shows exactly one source; `heroTiles` (IR-327) enforces it and the card names the source and window. The Decode tile's primary value is the **endpoint aggregate rate** in every source; the per-stream mean and the observed lane count ride the sub-label.
2. **Ephemeral frame:** `llm-live` (agent → hub → SSE) carries the proxy-derived block at the 2 s probe cadence. It is never written to `llm_snapshots`, rings, rollups or the journal.
3. **Durable short window:** `GET /api/v1/usage/live` (IR-323) answers true percentiles over raw `llm_requests` for 10–3600 s windows — the card's labels/chart and the fallback for capture-off setups and older agents.
4. **dsgb10 stats contract (as deployed)**: a `GET /metrics` Prometheus endpoint on the front-end (no auth on loopback) exposes the `tensorfold:` family:
   - `requests_running`, `requests_waiting` — front-end **gate**, not the engine scheduler,
   - `generation_tokens_total` (includes in-flight and suppressed tokens), `prompt_tokens_total`, `prompt_tokens_cached_total` (subset),
   - `time_to_first_token_seconds_sum/_count` — **mean only**, no histogram,
   - `request_prefill_seconds_sum/_count`, `request_queue_seconds_sum/_count` (engine wait: slot or earlier turn), `request_decode_seconds_sum/_count`,
   - `request_time_per_output_token_seconds_sum/_count` — completed-only TPOT (count = tokens, sum = decode seconds),
   - `context_tokens` / `max_context_tokens` — in-flight context, not KV-pool usage.

   Not published: KV used/pool, `slots_total`, the engine scheduler running/waiting split, and p95 histograms. `kvCachePct`, `slotsTotal`, `ttftP95Ms`, `e2eP95Ms` and `itlP95Ms` stay null. The deployed prefix is `tensorfold:`, not `dsgb10_*`; the applier reads `tensorfold:*` (IR-330).

5. **Range-aware hero chart (revised 2026-11-30, IR-335):** the serving-hero chart follows the menu range instead of a fixed now-window — 30m renders the 2 s probe ring (the hub `/llm/recent` clamp and the client ring widened to 1800 s / 900 passes); 1h/4h render probe minute buckets; 24h/week/month render probe hour buckets; a metrics-less engine keeps the captured aggregate at every range. Every tier names its source and window (`tok/s · last 30 m · engine · 2 s samples`, `… · captured`); the Decode/Prefill/Queue/KV/TTFT tiles stay 2 s live values. This supersedes the IR-330 research's "the hero chart is the 'now' surface" wording — ADR-0029's own revisit trigger ("the 60 s live window proves too coarse") fired. **Scale policy (revised 2026-12-02, IR-340):** every tier scales decode and prefill independently — per-series 0-floored domains (IR-110) — and carries no chart-level y axis; magnitudes come from the tiles, the peak sub-label and the hover tooltip. This supersedes IR-331's single shared tok/s scale on the ring tier (decode was invisible whenever prefill ≫ decode). **Window label (revised 2026-12-02, IR-341):** when the live 2 s ring covers less than the selected window, the hero names the actual covered window (`last N m`) in the legend, source line, aria-label and peak sub-label; the x-axis remains the sample extent.

## Consequences

### Positive

- The hero is live (≤ probe cadence + render) with engine truth when the engine publishes; the proxy live block remains the fallback for metrics-less engines.
- Every value is labelled with its source and window; no mixed semantics, no zero-guessing.

### Negative

- KV-pool usage, slots, the engine scheduler queue and p95 histograms remain unavailable; those fields stay null until the engine adds them.

- The proxy prefill estimate is ~2–8 % low and only available uncontended (measured: median 8,360 tok/s vs the engine's published 8.5–9.2 k on 160 k prompts; 24 of 191 requests uncontended in 24 h).
- One more SSE frame type and a new read endpoint to maintain.
- Old hubs log an error frame per probe pass until they update (deploy hub-first).

### Risks and mitigations

- Live-block memory growth → bounded ring (256 records / 5 min), pruned on read.
- Percentile honesty at small n → the card shows `n`, and the note names the window.
- Contract drift with the engine → the metric names above are the contract; the applier tolerates absence and the ADR records the versioning expectation (engine-side change ⇒ bump the engine's minor version).

## Implementation and validation

- IR-323 `usage/live`, IR-324 hero refresh, IR-325 proxy live stats, IR-326 `llm-live` frame, IR-327 hero presentation, IR-328 `dsgb10` identity + `/health` state, IR-329 the original contract + applier.
- IR-330 reads the deployed 13-series `tensorfold:` contract, adds mean TTFT and the 60 s now chart (IR-331…IR-334); IR-335 makes the chart range-aware (the 60 s window becomes the 30 m ring tier, buckets beyond).
- Validation: unit tests per piece (fixture streams, fake clocks, hub no-persist, feed exclusion); live probe on DGX-1:8081 with the DeepSeek setup (backend `dsgb10`, non-null decode/prefill/queue/tokens/ttftMean).

## Revisit triggers

- The engine adds KV/slots/histograms, changes the `tensorfold:` names, or drops the TPOT/context series.
- Another metrics-less engine class appears whose queue semantics the proxy cannot approximate.
- The 60 s live window proved too coarse in practice — it fired (IR-335); the standing trigger is now: the tiered chart windows prove wrong in practice (e.g. a fast-cadence node's ring covers less than 30 m, or bucket averages mislead at the hero).

## References

- `tasks/research-engine-metrics-realtime-overview.md` (evidence, measured baselines)
- IR-335 / `tasks/research-overview-hero-chart-range.md` (the range-aware chart revision)
- Epic IR-322 (stories IR-323…IR-329)
- ADR-0008 (capture proxy), ADR-0021 (ephemeral SSE rule), ADR-0026/0027/0028 (probe ownership and provenance)
- Operator fork of `Picom-code/pico-dgx-ds4`: #1 (upstream #39 + #49) and #2 (TPOT), main `bcab037`; `ds41f-4xgx10-switchless/docs/operations.md` (the `tensorfold:` table), `frontend/src/server.rs` (the exposition).
- Upstream `Picom-code/pico-dgx-ds4` #39/#49 remain open; the fork is the deployed contract until they merge.
