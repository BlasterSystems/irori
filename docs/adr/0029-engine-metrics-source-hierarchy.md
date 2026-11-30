# ADR-0029: Engine metrics source hierarchy and the dsgb10 stats contract

- **Status:** Proposed
- **Date:** 2026-11-30
- **Decision owners:** Not assigned
- **Scope:** LLM probe (`apps/agent`), capture proxy (`packages/proxy`), SSE contracts (`packages/core`), Overview hero (`apps/web`), external engine contract (`Picom-code/pico-dgx-ds4`)
- **Tags:** telemetry, probe, capture, sse, overview, engine, dsgb10
- **Supersedes:** None
- **Superseded by:** None

## Context

The Overview serving hero must show decode, prefill, queue and TTFT for whatever engine answers a probed port. Engines that publish metrics (vLLM, TensorFold, SGLang, q27, ds4, …) are covered by the per-backend probe appliers (IRI-004). The DeepSeek-V4.1-Flash deployment (`dsgb10` + `dsfront`, `Picom-code/pico-dgx-ds4`) publishes no metrics surface at all — its HTTP API is exactly `/health`, `/v1/models` and `/v1/chat/completions` — so every probe field is null and IR-320/321 substituted captured-request values from a 1 h bucket window, refreshed on the 60 s card timer. That reading is delayed (30 s capture flush + 60 s timer) and its window/p95 semantics are approximations.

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

dsfront gains a metrics endpoint (contract below). Irori's `dsgb10` applier (IR-328/329) reads it with the same null-when-absent rule as every other backend. This is the only source for KV-cache usage and the engine's own running/waiting split.

## Decision

1. **Source hierarchy:** engine metrics > proxy live block > captured history. A tile shows exactly one source; `heroTiles` (IR-327) enforces it and the card names the source and window. The Decode tile's primary value is the **endpoint aggregate rate** in every source; the per-stream mean and the observed lane count ride the sub-label.
2. **Ephemeral frame:** `llm-live` (agent → hub → SSE) carries the proxy-derived block at the 2 s probe cadence. It is never written to `llm_snapshots`, rings, rollups or the journal.
3. **Durable short window:** `GET /api/v1/usage/live` (IR-323) answers true percentiles over raw `llm_requests` for 10–3600 s windows — the card's labels/chart and the fallback for capture-off setups and older agents.
4. **dsgb10 stats contract** (the hand-off to the engine repo): a `GET /metrics` Prometheus endpoint on the front-end (no auth on loopback) exposing at least
   - `dsgb10_requests_running`, `dsgb10_requests_waiting` (held behind busy sessions), `dsgb10_slots_total`,
   - `dsgb10_kv_used_bytes`, `dsgb10_kv_pool_bytes` (the applier computes used/pool; a ratio form is not part of the contract),
   - `dsgb10_prefill_tokens_total`, `dsgb10_prefill_seconds_total`, `dsgb10_decode_tokens_total` (counters; prefill excludes reused tokens — report those separately, e.g. `dsgb10_prefill_reused_tokens_total`),
   - `dsgb10_ttft_seconds` / `dsgb10_e2e_seconds` / `dsgb10_itl_seconds` histograms,
   - `dsgb10_ring_lent` (0/1).

   Until the engine ships it, the applier reads only `/health` (IR-328) and every metric stays null; the proxy live tier covers decode/in-flight/TTFT.

## Consequences

### Positive

- The hero is live (≤ probe cadence + render) with zero engine changes and zero new storage.
- Every value is labelled with its source and window; no mixed semantics, no zero-guessing.
- KV cache and true queue depth have a defined path (engine counters) instead of being estimated.

### Negative

- The proxy prefill estimate is ~2–8 % low and only available uncontended (measured: median 8,360 tok/s vs the engine's published 8.5–9.2 k on 160 k prompts; 24 of 191 requests uncontended in 24 h).
- One more SSE frame type and a new read endpoint to maintain.
- Old hubs log an error frame per probe pass until they update (deploy hub-first).

### Risks and mitigations

- Live-block memory growth → bounded ring (256 records / 5 min), pruned on read.
- Percentile honesty at small n → the card shows `n`, and the note names the window.
- Contract drift with the engine → the metric names above are the contract; the applier tolerates absence and the ADR records the versioning expectation (engine-side change ⇒ bump the engine's minor version).

## Implementation and validation

- IR-323 `usage/live` (merged on this branch), IR-324 hero refresh, IR-325 proxy live stats, IR-326 `llm-live` frame, IR-327 hero presentation, IR-328 `dsgb10` identity + `/health` state, IR-329 this contract + the `/metrics` applier.
- Validation: unit tests per piece (fixture streams, fake clocks, hub no-persist, feed exclusion); deployment probe on DGX-1:8081 with the DeepSeek setup.

## Revisit triggers

- dsfront ships (or refuses) the `/metrics` contract.
- Another metrics-less engine class appears whose queue semantics the proxy cannot approximate.
- The 60 s live window proves too coarse or too noisy in practice.

## References

- `tasks/research-engine-metrics-realtime-overview.md` (evidence, measured baselines)
- Epic IR-322 (stories IR-323…IR-329)
- ADR-0008 (capture proxy), ADR-0021 (ephemeral SSE rule), ADR-0026/0027/0028 (probe ownership and provenance)
- `Picom-code/pico-dgx-ds4` `ds41f-4xgx10-switchless/frontend/src/server.rs:129-131` (HTTP surface), `engine/server/serve.cpp:1650-1663` (per-request timing log)
