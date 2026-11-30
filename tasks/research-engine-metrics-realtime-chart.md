# Research — Live engine metrics for DS4.1: the fork's `/metrics` → Irori near-realtime UI

**Tracker target:** Jira project **IR** (`blastersystems.atlassian.net`), resolved from `AGENTS.md` (task convention `IRI-<n>` → tracker key `IR`) and the existing `tasks/IRI-*.md` files. This document is research only; no tickets were created.

**Date:** 2026-11-30. **Scope:** agent LLM probe, `@irori/core` snapshot contract, hub SSE/ring, Overview hero and chart. **Engine:** `piresbruno/pico-dgx-ds4` (the fork actually deployed on DGX-1), not upstream `Picom-code/pico-dgx-ds4` alone.

---

## 1. Summary

The DS4.1 engine now serves a Prometheus `/metrics` endpoint on port 8081. Irori already probes that port every **2 s**, already receives the result over SSE, and already renders the hero tiles from the latest probe. The only reason the UI shows nothing is a **contract mismatch**: the `dsgb10` applier reads `dsgb10_*` series (`apps/agent/src/llm-probe.ts:1094-1129`), while the running engine publishes `tensorfold:*` series. The live hub snapshot confirms it: backend `dsgb10`, every metric `null`, `engineMeta` only `{engineConnected:true, contextLength:1048576}`.

The fix is therefore not "add a metrics pipeline". It is:

1. **Read the actual 13-series `tensorfold:` contract** in `applyDsgb10Metrics` (decode, prefill, queue, tokens, mean TTFT, queue/decode means, TPOT, context gauges). This makes the tiles live at the 2 s cadence immediately.
2. **Model mean TTFT honestly.** The engine publishes a summary, not a histogram; the UI must say "TTFT mean", not reuse the p95 field/label.
3. **Give the hero chart a 60 s live series.** The tiles update at 2 s; the chart still fetches minute-bucket history on a 60 s timer and falls back to captured data. Add a 60 s ring (server ring read + client append) and render it with axes, labels and the source named.
4. **Stop pretending KV/slots/p95 exist.** The engine does not publish them; those tiles stay `—` and say "not published". The context gauges are not KV-pool usage.

Near-realtime is already true for the tiles once (1) lands; (3) is what makes the chart near-realtime. No new storage, no browser scraping, no engine change required.

---

## 2. Live evidence (2026-11-30)

### 2.1 The deployed engine is the fork, not upstream

| Item | Evidence |
|---|---|
| Running repo | `piresbruno/pico-dgx-ds4` — the fork the owner serves DS4.1 from |
| Fork `main` | `bcab037` (2026-11-30 16:25Z), merge of #2; before that `60043f3` (16:04Z), merge of #1 |
| #1 | merged: upstream **#39 + #49** (`/metrics` + queue/decode/context series) |
| #2 | merged: adds `tensorfold:request_time_per_output_token_seconds` (TPOT summary) |
| Upstream | `Picom-code/pico-dgx-ds4` `main` `922dddb` still has **no** metrics; upstream #39 and #49 are **open** |
| Running process | setup `DeepSeek-4.1-Flash-1017`, DGX-1, port 8081, `apiKeySet:true`; restarted after #2 — the latest `/metrics` includes TPOT and the generation counter reset (60,732 → 7,120) confirms the restart |

The latest live endpoint now has all **13 series** (12 from #1 + TPOT from #2). A 12-series build without TPOT remains a compatibility case: the applier reads TPOT when present and leaves it null when absent.

### 2.2 The live endpoint

`curl http://10.0.10.4:8081/metrics` (also `http://dgx1.as267.com:8081/metrics`) returns 200, no auth, exactly:

```
# TYPE tensorfold:requests_running gauge
tensorfold:requests_running 1
# TYPE tensorfold:requests_waiting gauge
tensorfold:requests_waiting 0
# TYPE tensorfold:generation_tokens_total counter
tensorfold:generation_tokens_total 7120
# TYPE tensorfold:prompt_tokens_total counter
tensorfold:prompt_tokens_total 1166842
# TYPE tensorfold:prompt_tokens_cached_total counter
tensorfold:prompt_tokens_cached_total 0
# TYPE tensorfold:time_to_first_token_seconds summary
tensorfold:time_to_first_token_seconds_sum 149.744130759
tensorfold:time_to_first_token_seconds_count 4
# TYPE tensorfold:request_prefill_seconds summary
tensorfold:request_prefill_seconds_sum 137.523344
tensorfold:request_prefill_seconds_count 4
# TYPE tensorfold:request_queue_seconds summary
tensorfold:request_queue_seconds_sum 0.82294
tensorfold:request_queue_seconds_count 4
# TYPE tensorfold:request_decode_seconds summary
tensorfold:request_decode_seconds_sum 179.521476
tensorfold:request_decode_seconds_count 4
# TYPE tensorfold:request_time_per_output_token_seconds summary
tensorfold:request_time_per_output_token_seconds_sum 179.521476
tensorfold:request_time_per_output_token_seconds_count 4925
# TYPE tensorfold:context_tokens gauge
tensorfold:context_tokens 366318
# TYPE tensorfold:max_context_tokens gauge
tensorfold:max_context_tokens 1048576
```

Derived at that sample:

| Figure | Formula | Value |
|---|---|---|
| Mean TTFT | `Δttft_sum / Δttft_count` | 37.44 s |
| Mean prefill | `Δprefill_sum / Δprefill_count` | 34.38 s |
| Mean engine wait | `Δqueue_sum / Δqueue_count` | 0.21 s |
| Mean decode | `Δdecode_sum / Δdecode_count` | 44.88 s |
| Completed decode rate | `ΔTPOT_count / ΔTPOT_sum` | 4,925 / 179.521 = 27.43 tok/s (token-weighted, completed) |
| Mean time per output token | `ΔTPOT_sum / ΔTPOT_count` | 36.45 ms |
| Prefill rate | `Δ(prompt−cached) / Δprefill_sum` | 8,485 tok/s (cached = 0 here) |
| In-flight context | `context_tokens / max_context_tokens` | 366,318 / 1,048,576 = 34.9 % |

The live now-rate is `Δgeneration_tokens_total / Δt` at the 2 s probe. `generation_tokens_total` (7,120) counts in-flight tokens, so it is deliberately larger than the TPOT count (4,925 completed tokens); do not divide the generation counter by the completed decode seconds.

The endpoint also returns `/health` 200 `ok` and `/v1/models` **401 without the setup's API key** (the probe authenticates with the key from the setup; the hub snapshot shows model `deepseek-v4.1-flash`). The `/metrics` endpoint itself is unauthenticated.

### 2.3 What the hub currently reports

`GET /api/v1/nodes/7a575210-.../llm` (DGX-1):

```json
{"ports":[{"port":8081,"backend":"dsgb10","detected":true,
 "model":"deepseek-v4.1-flash",
 "decodeTps":null,"prefillTps":null,"queueRunning":null,"queueWaiting":null,
 "kvCachePct":null,"ttftP95Ms":null,"e2eP95Ms":null,"itlP95Ms":null,
 "engineMeta":{"engineConnected":true,"contextLength":1048576},
 "tokens":null,"origin":"irori","originSetupId":"e9ec190f-..."}]}
```

`GET .../llm/history?range=1h` returns minute buckets with `samples:30` per minute and **every metric null** — 30 probe passes per minute, all discarded by the prefix mismatch. The rollup pipeline is working; the applier is feeding it nulls.

### 2.4 The fork's contract

The fork's `docs/operations.md` (the #1/#2 diff) defines the semantics:

| Series | Type | Meaning |
|---|---|---|
| `requests_running` / `_waiting` | gauge | Front-end **gate** state, not the engine scheduler |
| `generation_tokens_total` | counter | Token IDs received from the engine, including in-flight work and tokens the frontend may suppress |
| `prompt_tokens_total` | counter | Full prompt length for completed requests with a first token |
| `prompt_tokens_cached_total` | counter | Reused KV prefix within those prompts (subset, clamped) |
| `time_to_first_token_seconds_sum/_count` | summary | Time from the chat handler to the first model token; **mean only** |
| `request_prefill_seconds_sum/_count` | summary | Engine prefill time (`Done.prefill_us`) |
| `request_queue_seconds_sum/_count` | summary | Engine time between receiving and starting (`Done.queue_us`): slot wait or an earlier turn of the same session |
| `request_decode_seconds_sum/_count` | summary | Engine time from first token to end (`Done.decode_us`) |
| `context_tokens` | gauge | Prompt plus tokens received so far, summed over in-flight requests; released at `DONE` or client disconnect |
| `max_context_tokens` | gauge | Engine context window from `HELLO`; absent while the engine is not connected |
| `request_time_per_output_token_seconds_sum/_count` | summary | **Live after #2:** one observation per decoded token, value = the request's decode time; sum = decode seconds, count = tokens; `Δcount/Δsum` = token-weighted completed decode rate |

The latest sample now includes TPOT: the engine restarted after #2, and the generation counter reset from 60,732 to 7,120. TPOT is completed-only, so it does not replace `generation_tokens_total` for the live now-rate; it is the completed-rate cross-check. A 12-series build without TPOT remains a compatibility case.

---

## 3. Current state in Irori (code evidence)

### 3.1 Detection is already right for this setup

`ownedByToBackend` maps `dsgb10` (`apps/agent/src/llm-probe.ts:297`), and the live snapshot confirms `backend:"dsgb10"`, `detected:true`, model known. The setup has `apiKeySet:true`, so the probe's `/v1/models` call succeeds. Detection is not the bug for the running setup.

There is still a robustness gap: if the engine has **no** API key configured, `/v1/models` returns 401, `first` is null, and the fall-through only tests `ds4_tokens_decoded_total`, SGLang info, EXL3 health and q27 — not `tensorfold:`. It then returns `vllm` (`llm-probe.ts:482-515`). Add a `tensorfold:` check before the vllm fallback.

### 3.2 The applier reads the wrong prefix

`applyDsgb10Metrics` (`apps/agent/src/llm-probe.ts:1068-1129`) still says "dsgb10 (dsfront) publishes no counters today" and reads:

- `dsgb10_requests_running` / `dsgb10_requests_waiting`
- `dsgb10_kv_used_bytes` / `dsgb10_kv_pool_bytes`
- `dsgb10_decode_tokens_total` / `dsgb10_prefill_tokens_total` / `dsgb10_prefill_reused_tokens_total`
- `dsgb10_ttft_seconds` / `dsgb10_e2e_seconds` / `dsgb10_itl_seconds` histograms
- `dsgb10_slots_total` / `dsgb10_ring_lent`

The running engine publishes none of those names; it publishes `tensorfold:*`. Every `promSum` returns null, so every field is null. The existing `tensorfold:` reads (`llm-probe.ts:919-967`) live inside `applyTensorFoldHealth`, which requires a **JSON** `/health` body with counters/live; the DS4.1 `/health` is plain text `ok`, so that path never runs for this backend.

### 3.3 The schema has p95, not mean

`LlmPortSnapshot` has `ttftP95Ms`, `e2eP95Ms`, `itlP95Ms` (`packages/core/src/llm.ts:61-63`) and no `ttftMeanMs`. The engine publishes only a TTFT **summary** (mean). The Overview's TTFT tile is hard-labelled "TTFT p95" (`apps/web/src/components/OverviewView.vue:873`) and the engine branch uses `hero.ttftP95Ms` (`apps/web/src/overview.ts:318`). With the current schema, even after the prefix fix the tile would be hidden or wrong. `LlmPanel` has the same p95-only line (`apps/web/src/llm-data.ts:147`).

### 3.4 The 2 s transport exists; the chart does not use it

- Agent cadence: `DEFAULT_LLM_CADENCE_MS = 2000` (`apps/agent/src/config.ts:45`).
- Hub: every `llm` frame pushes a ring entry and forwards an SSE `llm` event (`apps/server/src/hub.ts:441-444`).
- Ring: 900 entries per node (`apps/server/src/rings.ts:4`), but the interface exposes only `latestLlm` (`:55`); the REST route returns only the latest (`apps/server/src/app.ts:1331-1349`).
- Web store: `llm` is a `Map<nodeId, LlmEntry>` holding only the latest (`apps/web/src/live.ts:24-30,71`); `ingest` replaces it on every frame.
- History: `llm_snapshots` are rolled into minute/hour/day buckets (`apps/server/src/llm-rollups.ts:30-55`); `buildLlmHistory` returns those buckets (`apps/server/src/llm-history.ts:20-55`). At a 1 h range that is 60 minute points, not a 60 s now series.
- Overview: `refreshCharts` fetches `/llm/history` on mount, on range change and on the **60 s** `cardsTimer` (`OverviewView.vue:243-283,605-610`); it falls back to captured usage when the history points are all-null (`:267-283`). The hero chart is a bare `LensChart` (`:878`), no axes; the peak sub-label comes from the history bucket (`:722`). The note says "60 s window" while the chart follows the 1 h range — the exact contradiction in the screenshot.

### 3.5 The token ledger is ready

`apps/server/src/ledger.ts:49-56` diffs cumulative counters and treats a decrease as an engine restart (re-baseline, no negative tokens). Once the applier maps `generation_tokens_total → tokens.generated`, `prompt_tokens_total → tokens.prompt`, `prompt_tokens_cached_total → tokens.cached`, the M7 ledger starts recording DS4.1 traffic without further changes. The prompt/cached mapping is the correct one: prompt is the total, cached is a subset.

### 3.6 The ADR is stale

ADR-0029 (`docs/adr/0029-engine-metrics-source-hierarchy.md:52-57`) specifies `dsgb10_*` names, KV bytes, slots and histograms. The deployed contract is `tensorfold:*`, has no KV/slots/histograms, and uses summaries. The ADR is **Proposed**, so it can be revised rather than superseded; it should record the fork's actual series and the missing fields.

---

## 4. Gap analysis

| # | Gap | Severity | Why |
|---|---|---|---|
| 1 | Applier reads `dsgb10_*`; engine publishes `tensorfold:*` | **P0** | Every engine field is null; the hero is still on the captured fallback |
| 2 | No mean-TTFT field/label | **P1** | The engine only publishes a summary; the UI's p95 tile cannot show it |
| 3 | No 60 s live series for the chart | **P1** | Tiles are 2 s; the chart is minute history refreshed every 60 s |
| 4 | Chart has no axes, no source/window, per-series scale | **P1** | The screenshot's line is unreadable and the "60 s" note lies |
| 5 | Queue is labelled as engine queue | P2 | `requests_running/waiting` are the **gate**, not the engine scheduler |
| 6 | KV/slots/p95 absent | P2 | The engine does not publish them; tiles must say so, not invent |
| 7 | 401 `/v1/models` falls through to vllm | P2 | An unkeyed engine would get the wrong applier |
| 8 | ADR-0029 contract is wrong | P2 | The next implementer would re-add `dsgb10_*` |
| 9 | History rollup lacks mean TTFT/context | P3 | Only matters for long-range TTFT/context history; the live tile uses the probe |

---

## 5. Proposed design

### Decision 1 — Read the deployed `tensorfold:` contract in `applyDsgb10Metrics`

Replace the `dsgb10_*` reads with the 12 live series, preserving the null-when-absent rule and the counter-reset guard in `sample()`:

| Engine series | Irori field | Formula / rule |
|---|---|---|
| `tensorfold:requests_running` / `_waiting` | `queueRunning` / `queueWaiting` | Gauge; `engineMeta.queueSource = "gate"` |
| `tensorfold:generation_tokens_total` | `decodeTps` | `sample("tf:gen", counter).rate` over the 2 s probe; includes in-flight |
| `tensorfold:prompt_tokens_total` | `tokens.prompt` | Cumulative; ledger |
| `tensorfold:prompt_tokens_cached_total` | `tokens.cached` | Cumulative subset; clamp to prompt |
| `tensorfold:generation_tokens_total` | `tokens.generated` | Cumulative; ledger |
| `tensorfold:request_prefill_seconds_sum/_count` | `prefillTps` | `Δ(prompt−cached) / Δprefill_sum`; if the summary is absent or zero, fall back to `Δprompt / Δt` |
| `tensorfold:time_to_first_token_seconds_sum/_count` | `ttftMeanMs` (new) | `Δsum / Δcount × 1000`; label **mean** |
| `tensorfold:request_queue_seconds_sum/_count` | `engineMeta.queueWaitMs` | `Δsum / Δcount × 1000`; engine wait (slot / earlier turn), not the front-end gate |
| `tensorfold:request_decode_seconds_sum/_count` | `engineMeta.decodeMs` | `Δsum / Δcount × 1000` |
| `tensorfold:context_tokens` | `engineMeta.contextTokens` | Gauge; in-flight context, **not** KV pool |
| `tensorfold:max_context_tokens` | `engineMeta.maxContextTokens` | Gauge; absent while disconnected |
| `tensorfold:request_time_per_output_token_seconds_sum/_count` | `engineMeta.completedDecodeTps` / `tpotMs` | Live in the 13-series build; `Δcount/Δsum` or `Δsum/Δcount`; completed-only; null when absent |

Keep `kvCachePct`, `slotsTotal`, `ttftP95Ms`, `e2eP95Ms`, `itlP95Ms` null: the engine does not publish them. Keep `/health` for `engineConnected` / `ringLent` / `holdLimitS`. Add the `tensorfold:` detection in the fall-through so an unkeyed engine is still classified.

### Decision 2 — Model mean TTFT explicitly

Add `ttftMeanMs: number | null` to `LlmPortSnapshot` (`packages/core/src/llm.ts`), to `HeroData`, and to the web REST parser (`apps/web/src/api.ts:740-760`). `heroTiles` uses `ttftP95Ms ?? ttftMeanMs`; when the value is the mean, the tile label becomes "TTFT mean" and the sub-label says "mean · engine". `LlmPanel` falls back to the mean. `engineReportsMetrics` counts it. Never write a mean into `ttftP95Ms`.

### Decision 3 — A 60 s live series for the hero chart

Recommended: **server ring read + client ring append**.

- Add `recentLlm(nodeId, sinceMs): LlmRingEntry[]` to `Rings` (`apps/server/src/rings.ts`). The existing 900-entry ring already holds 30 min at 2 s; iterate backwards from `head`, collect entries with `serverTimeMs >= since`, reverse.
- Add `GET /api/v1/nodes/:id/llm/recent?windowSec=60` (clamp 5–300 s) next to the existing `/llm` route (`apps/server/src/app.ts:1331`). Return the entries; no DB query.
- Add a bounded client ring per node in `apps/web/src/live.ts` (cap 60 entries, newest last); `ingest` appends every `llm` event. On mount / node change, seed from `/llm/recent?windowSec=60`, then append SSE.
- The Overview builds the hero chart from the last 60 s of the selected port's snapshots: decode `decodeTps`, prefill `prefillTps`, time `probedAtMs`/server time. 30 points at 2 s.
- On a server restart or page reload the ring is empty for at most one window; show "collecting" for <3 points rather than drawing a misleading line.

Rejected: client-only ring (loses 60 s on every reload), DB raw query every 2 s (needless load), agent-side ring in every `llm` frame (larger frames, duplicates the hub's ring), browser scraping (CORS/auth/topology).

### Decision 4 — The hero chart is a 60 s "now" chart, labelled

- Source: engine live ring when the port reports engine metrics; otherwise the proxy `llm-live` ring / captured history, labelled as today.
- Render with `LensChart` `labeled`: y axis in tok/s, x labels with **seconds** (`HH:MM:SS`), legend for decode/prefill, source + window line ("last 60 s · engine · 2 s samples").
- Use a **shared scale** for decode and prefill (both tok/s) so the y axis is truthful. If the owner prefers per-series scale, keep the legend but no y axis; state that tradeoff.
- Replace the "peak hour N" sub-label with "peak 60 s N" (or "now · 2 s probe") because the tile is a 2 s value, not an hour average.
- The range selector continues to drive the lower cards and the node-detail history. The hero chart is the "now" surface; its label must not say the range's window.

### Decision 5 — Honest labels for what is absent

- Queue: "gate running · waiting"; optional "engine wait 0.5 s" from `request_queue_seconds`.
- TTFT: "TTFT mean" when the engine summary is the source; "TTFT p95" only when a real histogram exists (not this engine).
- KV cache: `—` with a tooltip "engine does not publish KV-pool usage". Do **not** map `context_tokens/max_context_tokens` to KV; that is in-flight context, not the pool.
- Context: show `context_tokens / max_context_tokens` in the engine meta/tooltip, or a small "context in flight" line; never as the KV tile.
- ITL: hidden (no histogram; the optional TPOT summary is a completed-request figure, not a live ITL).
- Slots: hidden (not published).

### Rejected alternatives

- **Scrape `/metrics` from the hub directly.** The hub is not on the engine's loopback, has no per-node network path guarantee, and would duplicate the agent's provenance/auth model. Rejected.
- **Poll `/metrics` from the browser.** CORS, LAN exposure, and the agent already does it at 2 s. Rejected.
- **Keep the captured proxy as the primary now that engine metrics exist.** The engine counters include in-flight and suppressed tokens; the proxy only sees delivered chunks. Engine truth wins; captured remains the fallback for metrics-less engines. Rejected as primary.
- **Persist 2 s samples in Postgres.** The ring is ephemeral and the minute rollup is the durable history; a 2 s table is write amplification for a 60 s view. Rejected.
- **Map the TTFT mean into `ttftP95Ms`.** Dishonest and would break the p95 label. Rejected.
- **Use `context_tokens` as KV cache.** Different quantity; would read 30 % while the KV pool is unknown. Rejected.

---

## 6. Phased delivery plan (epic + stories)

Order: the applier fix is independent and unblocks the tiles; the schema/label story follows; the live chart is the UI completion; the optional series/history is last.

| # | Story | Priority | Scope |
|---|---|---|---|
| 1 | Read the deployed `tensorfold:` metrics in the `dsgb10` applier | **P0** | agent + tests |
| 2 | Mean TTFT contract and honest hero labels | **P1** | core + web + ADR/docs |
| 3 | 60 s live series and labelled hero chart | **P1** | server + web + tests |
| 4 | Optional TPOT/context/history and edge cases | **P2** | agent + server + docs |

### Story 1 — P0: `tensorfold:` applier

**Scope (agent + tests):**
- Replace the `dsgb10_*` reads in `applyDsgb10Metrics` with the 12-series table in Decision 1.
- Add `ttftMeanMs` to the local `LlmMetrics` type; keep KV/slots/p95 null.
- Add `engineMeta.queueSource="gate"`, `queueWaitMs`, `decodeMs`, `contextTokens`, `maxContextTokens`.
- Add the `tensorfold:` fall-through detection before the vllm default.
- Keep `applyTensorFoldHealth` for the JSON-health TensorFold builds; factor a small Prom-series helper if it avoids duplicate parsing, but do not merge the two semantics.
- Fixtures: the live exposition (12 series) plus a no-TPOT and a with-TPOT variant; a counter-reset case; a cached-heavy prompt.

**Acceptance criteria:**
- A live probe of DGX-1:8081 returns non-null `decodeTps`, `prefillTps`, `queueRunning`, `tokens.prompt/cached/generated`, `ttftMeanMs`, and the engine meta fields.
- `decodeTps` advances during an open stream (the counter includes in-flight tokens).
- `prefillTps` uses `Δ(prompt−cached)/Δprefill_sum`, not the raw prompt rate; a 95 % cached turn does not inflate it.
- A counter reset yields a null rate for that pass and a clean re-baseline next pass.
- With `/metrics` absent, every field stays null and the live/captured fallback remains.
- An engine with a 401 `/v1/models` and `tensorfold:*` metrics is classified `dsgb10`, not `vllm`.

### Story 2 — P1: mean TTFT contract and labels

**Scope (core + web + ADR/docs):**
- Add `ttftMeanMs` to `LlmPortSnapshot` and the web parser; add it to `HeroData`, `engineReportsMetrics`, `heroDataForPort`.
- `heroTiles`: engine branch uses `ttftP95Ms ?? ttftMeanMs`; add `ttftLabel` ("TTFT p95" / "TTFT mean"); sub-label "mean" when applicable.
- `LlmPanel`: mean fallback.
- Queue sub-label: "gate" when `engineMeta.queueSource === "gate"`; optional wait mean.
- KV tile: "—" + "not published" tooltip; context meta shown separately.
- Update ADR-0029 §4 to the fork's `tensorfold:*` contract; record the missing KV/slots/histograms and the gate-vs-scheduler distinction. Update `docs/CONFIGURATION.md` if it names the old series.
- Tests: schema parse with/without `ttftMeanMs`; tile label mean vs p95; no mean written into p95.

**Acceptance criteria:**
- The DGX-1 hero shows Decode, Prefill, Queue, TTFT mean and tokens from the engine source; KV shows "—".
- The TTFT tile says "mean" and the value equals `Δttft_sum/Δcount`.
- `engineReportsMetrics` is true with only mean TTFT + decode/prefill; the captured note disappears.
- ADR-0029 names `tensorfold:*`, not `dsgb10_*`, and lists KV/slots/histograms as not published.

### Story 3 — P1: 60 s live series and labelled chart

**Scope (server + web + tests):**
- `Rings.recentLlm(nodeId, sinceMs)`; `GET /api/v1/nodes/:id/llm/recent?windowSec=60` (clamp 5–300).
- `live.ts`: bounded per-node `llm` ring (60 entries), seeded from the endpoint, appended on SSE.
- Overview: build the hero chart from the last 60 s of the selected port; engine source when available, else the existing live/captured fallback.
- `LensChart` labeled with y (tok/s), x (seconds), legend, source/window; shared scale; remove the duplicate manual legend.
- Replace the history peak sub-label for engine heroes with "peak 60 s" or "now · 2 s probe".
- Keep the 60 s timer for the lower cards; the hero chart updates on the SSE ring.

**Acceptance criteria:**
- The hero chart has ~30 points at 2 s, matching the tile values within one probe.
- The chart says "last 60 s · engine · 2 s samples"; no "60 s" label on a 1 h chart.
- Axes are readable: tok/s y labels and `HH:MM:SS` x labels.
- Reloading the page seeds the chart from the server ring (no 60 s blank).
- With engine metrics absent, the captured/live fallback chart is unchanged and labelled.

### Story 4 — P2: TPOT/context/history and edge cases

**Scope (agent + server + docs):**
- Read the live `request_time_per_output_token_seconds`; expose `engineMeta.completedDecodeTps` / `tpotMs`; label "completed" (not the live rate).
- Expose `contextTokens`/`maxContextTokens` in the engine meta; optional "context in flight" line.
- Optional: add `ttftMeanMs` and context to the minute rollup/history if the owner wants long-range TTFT/context charts. The live tile does not need it.
- Document the 12-series fallback (older builds without TPOT).

**Acceptance criteria:**
- The probe reads TPOT; `Δcount/Δsum` matches the completed decode rate; the tile still uses `generation_tokens_total` for the live rate.
- A 12-series build without TPOT leaves TPOT fields null; no fabricated value.
- The context gauge is shown as context, never as KV.
- The 12-series fallback is documented.

---

## 7. Risks and open questions

1. **The running binary has restarted after #2.** The latest sample includes TPOT; the generation counter reset (60,732 → 7,120) confirms it. The applier must still tolerate a 12-series build (no TPOT).
2. **Upstream is behind the fork.** `Picom-code` `main` has no metrics; #39/#49 are open. The fork is the deployed contract. Pin the ADR/applier to the fork's `tensorfold:*` names and note the upstream merge as the long-term home.
3. **TTFT mean vs p95.** The engine has no histogram. Recommendation: show mean, labelled; keep p95 for engines that publish it. Do not silently relabel.
4. **Chart scale.** Shared scale makes the y axis truthful but prefill spikes can dwarf decode. Per-series scale keeps both legible but cannot show a y axis. Recommendation: shared scale for the now chart; if the owner prefers per-series, keep the legend and no y axis and say so.
5. **Ring lifetime.** The server ring is in-memory (900 entries = 30 min at 2 s) and resets on restart. The client ring is 60 entries. Reload seeds from the server; a server restart shows "collecting" for one window. Acceptable for a now chart; not history.
6. **Counter resets and first sample.** `sample()` seeds at 0 and guards `dt < 10 s`; a reset returns null and re-baselines. The first probe after a restart shows 0 for 2 s. The UI should not read that as "engine idle" without the probe age.
7. **API-key detection.** The running setup has `apiKeySet:true`; an unkeyed engine returns 401 on `/v1/models`. The `tensorfold:` fall-through is required; otherwise it is misclassified as vllm.
8. **No KV/slots/p95.** The engine does not publish them. The UI must not invent; the context gauges are not KV. If the owner needs KV, it is a new engine series, not an Irori calculation.
9. **`request_queue_seconds` semantics.** It is engine time between receiving and starting (slot wait or an earlier turn of the same session), not the front-end gate wait. Label it "engine wait", not "queue depth".
10. **`context_tokens` is in-flight only.** It is released at `DONE`/disconnect and is 0 when idle. It is not a high-water mark or a pool gauge.

**Open decisions with proposed defaults:**
- Hero chart window: **60 s now** (default); range selector for lower cards.
- TTFT: **mean**, labelled.
- Chart scale: **shared tok/s**.
- Live series source: **server ring read + client append**.
- TPOT: **read it** as a completed-rate meta; do not replace the live `generation_tokens_total` now-rate.
- Context: **engine meta/tooltip**, not the KV tile.

---

## 8. Overlap findings

- **IR-322 epic (IR-323…IR-329) is Done.** This is a follow-up, not a duplicate. IR-327's "chart falls back to the captured usage series" remains correct for metrics-less engines; it is not the DS4.1 behavior after this work.
- **IR-320/IR-321** shipped the captured fallback. It stays for engines that publish no metrics; DS4.1 stops using it once the applier reads the engine.
- **IR-110** shipped per-series chart scaling; the labelled now chart can reuse the geometry but needs the shared-scale/axes decision above.
- **ADR-0029** is Proposed and its `dsgb10_*` contract is stale; revise it to the fork's `tensorfold:*` series (and the missing fields), or supersede it if the owner prefers a new record.
- **Engine PRs:** fork #1 (merged: upstream #39 + #49) and #2 (merged: TPOT); upstream `Picom-code` #39/#49 still open. Link them in the Irori ticket; do not duplicate the engine work.

---

## 9. Approval gate

| Story | Priority | Scope |
|---|---|---|
| 1. Read the deployed `tensorfold:` metrics in the `dsgb10` applier | **P0** | agent + tests |
| 2. Mean TTFT contract and honest hero labels | **P1** | core + web + ADR/docs |
| 3. 60 s live series and labelled hero chart | **P1** | server + web + tests |
| 4. TPOT/context/history and edge cases | **P2** | agent + server + docs |

**No tickets have been created.** Approve the epic and stories (or adjust the scope/priorities) and I will create them in Jira IR, verify each one, and write the keys back into this document.
