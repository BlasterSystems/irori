# Research — engine metrics and a realtime Overview hero

- **Date:** 2026-11-30
- **Tracker target:** Jira project **IR** (`blastersystems.atlassian.net`), resolved from `AGENTS.md` (task convention `IRI-<n>` / tracker lifecycle), `docs/DEVELOPMENT_PROCESS.md` §9, and the existing `tasks/IR-*.md` + `tasks/IRI-*.md` files. Live check: REST `search/jql` for `project = IR` returned the current backlog (IR-320/321 Done, IR-312 To Do).
- **Baseline build:** hub `dev-0.9.0-1` (deployed dev), i.e. `feat/ir-320-321-overview-without-engine-metrics` on top of `main@d3a6ee9` (0.8.0). The IR-321 fallback under discussion is branch work, not on `main`.
- **Tickets (created 2026-11-30 after approval):** **IR-322** epic; stories **IR-323**–**IR-329** (mapping in the delivery plan below). Epic carries a remote link to this document; every story links back to it.
- **Status:** research approved; tickets filed. No implementation code in this document.

---

## Summary

The engine serving DGX-1:8081 (`DeepSeek-4.1-Flash-1017`) is **dsgb10 + dsfront**, a from-scratch C++/CUDA TP=4 engine with a Rust OpenAI-compatible front-end. It publishes **no metrics endpoint**: its HTTP surface is exactly `/health`, `/v1/models`, `/v1/chat/completions` (`Picom-code/pico-dgx-ds4 @ main: ds41f-4xgx10-switchless/frontend/src/server.rs:129-131`).

Irori's probe therefore classifies it as `vllm` (the OpenAI-compatible fallback), fetches `/metrics`, gets 404, and reports every metric `null`. IR-320/321 then substitute **captured-request** figures (decode, TTFT p95) from the last **1 h** of proxy records, refreshed on the **60 s** card timer. That is why the card shows *some* information but delayed: the window is a long average, the capture flush is up to 30 s, and the card refresh is up to 60 s.

The engine does have a genuinely realtime source Irori already owns: the **capture proxy** sees every request and every streamed token on the node, in the agent process. A per-port live block (in-flight requests, rolling 60 s decode/ TTFT/prefill, error rate) computed there and carried on the existing 2 s probe cadence would make the card live with **zero engine cooperation**. Engine-side `/metrics` remains the only way to get KV-cache and true queue depth; that is a cross-repo contract decision for the owner.

---

## Current state (evidence)

### 1. How the engine works (dsgb10 / dsfront)

From the engine repo (`Picom-code/pico-dgx-ds4`, path prefix `ds41f-4xgx10-switchless/`):

- **Topology:** four GB10 boxes (ranks 0–3), tensor parallel 4 over a switchless ConnectX-7 ring; one `dsgb10_rank` process per box, all running the same steps. Rank 0 runs the Rust front-end `dsfront` (`README.md` § "Where it stands", `docs/engine.md` § Process model).
- **Front-end:** OpenAI-compatible HTTP — `/v1/models` (auth, `owned_by: "dsgb10"`, `max_model_len` from the engine), `/v1/chat/completions` (streaming + non-streaming), `/health` (no auth; 200 `ok`, 503 `engine not connected`, or 503 `the ring is lent to a development job: requests wait up to N s`) (`frontend/src/server.rs:238-258`).
- **Sessions:** the front-end keeps per-session state and reuses the longest common prefix exactly; a session's KV state lives in device memory and spills to a disk tier (`docs/engine.md` § Serving, § Process model step 6).
- **Scheduling:** prefill runs as a sequence-parallel CED pass; decode runs speculative DSpark drafts. Batching (`--slots`) puts several sessions' rows in one step; `kMaxRows` is 16, one session's rows stay ≤ 8 (`docs/batching.md` § Status, § B4). The owner states this deployment runs **up to 16 lanes in parallel**.
- **Per-request timing is logged, not exposed:** `serve: req <id> session …: prompt N, reused R, prefill X ms (Y tok/s), Z tokens in T ms (W tok/s), <stop>; …` plus a turn breakdown (`engine/server/serve.cpp:1650-1663`). In this deployment those lines are **not** in Irori's log store: `/api/v1/logs?setupId=e9ec190f…` returns only driver/proxy lines — the engine is daemonized by the recipe script, so its stdout never reaches the agent.
- **Benchmark methodology (validated, and it matches Irori's):**
  - `bench/bench.py`: decode tok/s = `(completion_tokens − 1) / (first visible token → last visible token)`; TTFT = send → first content delta; token counts are the **server's** `usage`; cold prefill = `prompt_tokens / total` with a unique prefix; agentic turns measure prefix reuse via `cached_tokens`.
  - `docs/speed-bench.md`: NVIDIA AIPerf SPEED-Bench, 1,138 turns, `--concurrency 1` and `16`; reports per-request decode, endpoint total (`Σ tokens / Σ decode time`), first-token median/p90, streams at work, draft acceptance. Headline: 112.3 tok/s per request at c1; 19.5–26.2 per request and 245–326 tok/s endpoint total at c16. **Concurrency is part of every number.**
  - Irori's own bench already uses the same convention (`apps/agent/src/bench/stream.ts:5-8`: first visible → last visible token, usage tokens).

**Implication:** per-request decode rate and endpoint aggregate throughput differ by ~5–10× at 16 lanes. Any single "Decode tok/s" tile is ambiguous unless it names the semantic and the lane count.

### 2. What Irori probes today

- Cadence: heads/standalone full probe every **2 s**, workers detection-only every **10 s** (`apps/server/src/hub.ts:64-65`, `apps/agent/src/main.ts:68-77`). Each pass → WS → SSE `llm` frame + ring + `llm_snapshots` (`apps/server/src/hub.ts:425-437`).
- Detection order: `/slots` → `/api/v0/models` → `/api/tags` → `/v1/models` (`owned_by` regex `ds4|sglang|exl3|q27|tensorfold`) → `/metrics` (`ds4_*`, `q27_*`) → `/server_info` → `/health` (exl3) → else **`vllm`** (`apps/agent/src/llm-probe.ts:1-16, 484-560`).
- `owned_by: "dsgb10"` matches none of the regexes → falls through to `vllm` (`apps/agent/src/llm-probe.ts:281-289`), and the vLLM applier fetches `/metrics` → 404 → `{}` → every field null (`apps/agent/src/llm-probe.ts:560-610`).
- Live probe snapshot for DGX-1:8081 (2026-11-30 ~04:53Z): `backend: "vllm"`, `detected: true`, `model: "deepseek-v4.1-flash"`, `engineMeta.contextLength: 1048576`, all of `decodeTps/prefillTps/queueRunning/queueWaiting/kvCachePct/ttftP95Ms/e2eP95Ms/itlP95Ms/tokens` null, `origin: "irori"`, `originSetupId` = the DeepSeek setup.
- The probe's HTTP calls go **through the setup's capture proxy** (`:8081 → 127.0.0.1:33233`, from the setup log), so the proxy is on the probe path but the probe has nothing engine-side to read.

### 2a. Backend coverage — what the card gets with zero configuration

Detection is automatic per port (cached 60 s, re-detected after 3 consecutive failures); the setup's port is auto-added to the node's probe list on save (`apps/server/src/setups-service.ts:749-754`). The card fills whatever the backend publishes and leaves the rest `—` (`packages/core/src/llm.ts:52-80`; appliers `apps/agent/src/llm-probe.ts:560-1100`).

| Backend | Detected by | Decode | Prefill | Queue | KV | TTFT/E2E/ITL | Cache-hit sub-label |
|---|---|---|---|---|---|---|---|
| **vLLM** | `/v1/models` fallback → `/metrics` | ✅ | ✅ | ✅ running+waiting | ✅ | ✅ / ✅ / ✅ | ✅ |
| **TensorFold** | `/api/v0/models` or `/v1/models` `owned_by: tensorfold` | ✅ | ✅ | ✅ running+waiting | ✅ | — | ✅ classic `/health`, — native `/metrics` |
| llama.cpp | `/slots` array (or 401/403) | ✅ | ✅ | ✅ running only | — | — | ✅ |
| SGLang | `/server_info` / `owned_by` | ✅ | ✅ | ✅ running+waiting | — (pool size in meta) | — | ✅ |
| EXL3 | `/health` `{ok,busy}` / `owned_by` | ✅ | ✅ | ✅ 0/1 busy | — | — | — |
| q27 | `owned_by` / `q27_*` metrics | ✅ | ✅ | ✅ running only | ✅ | ✅ / ✅ / ✅ | — |
| ds4 | `owned_by` / `ds4_tokens_decoded_total` | ✅ | ✅ | ✅ running only | — | — | — |
| LM Studio / Ollama | `/api/v0/models` / `/api/tags` | — | — | — | — | — | — |
| **dsgb10/dsfront (today)** | falls through to `vllm`, `/metrics` 404 | — | — | — | — | — | — |

So: swapping the recipe to **vLLM** fills every tile with engine truth at 2 s cadence; **TensorFold** fills all but TTFT (it publishes no latency histogram). Nothing else needs configuring. The live-block work in this document exists for the bottom row only — engines that publish nothing.

### 3. What the capture proxy measures

- One record per captured inference request at completion: `ttftMs` (request start → first content delta), `decodeTps` (`completion_tokens / (last delta − first delta)`), `promptTokens/completionTokens/cachedTokens/reasoningTokens` from the server's `usage`, `durationMs`, status/error, model, port, setup (`packages/proxy/src/capture.ts:178-260, 341-372`; contract `packages/core/src/usage.ts:70-110`).
- Flush to the hub every **30 s** by default (`IRORI_USAGE_FLUSH_MS`, `apps/agent/src/config.ts:89-92`), acked ≤500-event batches, deduped by client UUID (`apps/agent/src/usage-sync.ts`).
- Hub inserts and emits an SSE `usage` frame per request (`apps/server/src/hub.ts:529-538`). The web keeps the last 50 (`apps/web/src/live.ts:20, 286-291`).
- **Measured flush lag** (last 24 h, n=133 requests): median **13.3 s**, p95 **28.1 s**, max **29.2 s** from request completion to hub `received_at`.

### 3a. Prefill accuracy (measured)

- The engine's own prefill truth exists only in its log line (`prefill X ms (Y tok/s)`, `serve.cpp:1650-1654`), which does not reach the hub. Over HTTP there is no prefill figure at all.
- Proxy estimate: `Σ(prompt − cached) / Σ(prefill time)`, with prefill time approximated by TTFT. Validated against the engine's published cold-prefill 8.5–9.2k tok/s on 160 k-token prompts:
  - strictly uncontended (no other request overlapping the whole TTFT), prompt ≥64 k: **median 8,360 tok/s, p90 8,401** (n=20) — ~2–8 % low, the gap being tokenization + first-token step + transport;
  - all uncontended requests: median 8,403; prompts <8 k: 7,303 (overhead-dominated, unreliable per request);
  - only **24 of 191** requests in 24 h were strictly uncontended — with up to 16 lanes the estimate is often unavailable and must be null, not guessed.
- Cached tokens are reported by this engine (85/191 rows; e.g. 159,744 of 160,637 cached with a 314 ms TTFT), so reused prefill is excluded from the numerator.
- Exact prefill requires the engine's counters (`computed_tokens_total / prefill_seconds_total`, the TensorFold pattern) — IR-329.

### 4. How the Overview card fills today (IR-321 branch)

- `heroWithCaptured` fills only `decodeTps` and `ttftP95Ms`, only when the probe reports no metrics at all, only for the same model, and only if the captured values exist (`…/apps/web/src/overview.ts:160-178`). Prefill, queue and KV stay `—`.
- Source: `GET /api/v1/usage/overview?range=1h&nodeId&model`, refreshed **only** by the 60 s cards timer and by a watch on the hero key/model — not by `usage` SSE frames (`…/apps/web/src/components/OverviewView.vue:440-457, 541-546, 555-567`).
- Window: `HERO_CAPTURED_RANGE = "1h"` because the usage API's shortest range is 1 h (`packages/core/src/usage-api.ts:10`).
- **Window semantics are wider than the label:** `rangeWindow` floors `now − range` down to the hour (`apps/server/src/usage-store.ts:169-175`), so "1h" at 04:53 reads from **03:00** (~1 h 53 m of data).
- **The p95 is an approximation:** complete buckets contribute a request-weighted mean of per-bucket p95s; only the open (current) hour is a true `percentile_cont(0.95)` over raw rows (`apps/server/src/usage-store.ts:673-674, 746-749`).
- **Decode semantics differ by source:** the probe's `decodeTps` for vLLM is the **counter rate across the engine** (aggregate); the captured KPI is a **token-weighted mean of per-request rates** (`apps/server/src/usage-store.ts:749`). The hero tile silently changes meaning when the fallback engages.
- The hero sparkline reads probe history (`llm_buckets`), which is all null for this engine, so the chart area is empty even though captured usage has an hourly series (`apps/web/src/components/OverviewView.vue:240-280`).

### 5. Live baseline (2026-11-30)

| Observation | Value |
|---|---|
| `GET /api/v1/usage/overview?range=1h` | 55 requests, 5 errors, prompt 2.90 M, completion 20.8 k, TTFT p50 4.4 s, **p95 15.9 s**, decode 115.8 tok/s |
| Max concurrent captured requests, last 24 h | 4 |
| Per-request decode under concurrency (sample) | 27–80 tok/s |
| Capture → hub lag | median 13.3 s, p95 28.1 s |
| Card refresh | 60 s timer |
| Engine HTTP surface | `/health`, `/v1/models`, `/v1/chat/completions` — no `/metrics` |

---

## Gap analysis

1. **Staleness chain:** request end → (≤30 s flush) → DB → (≤60 s card timer) → UI. Worst case ~90 s; measured median already ~13 s before the UI timer. The values are also 1–2 h means, so a change decays slowly.
2. **Mislabeled window:** "last 1h" reads from the previous hour boundary (up to ~2 h), and the p95 is a weighted mean of bucket p95s, not a window percentile.
3. **Mixed decode semantics:** aggregate (probe) vs per-stream mean (captured) under the same label; on a 16-lane engine these differ by ~5–10×.
4. **No concurrency view:** the engine's defining property (up to 16 lanes, 1 slot per session, held requests behind a busy session) is invisible; "Queue" is always `—`.
5. **No KV/prefill:** KV needs the engine (session pool bytes / positions); prefill can be estimated from captured prompt tokens and TTFT only when uncontended.
6. **Empty sparkline:** probe history is null for this engine; captured usage has the series but the chart does not use it.
7. **Unknown engine identity/state:** `openai-compatible` hides that this is `dsgb10` with a known `/health` state; a lent ring (503, "requests wait up to N s") looks like unexplained latency.
8. **No source provenance on the card:** the operator cannot tell engine truth from captured inference, nor how old it is.

---

## Proposed design

### Decision (recommended): three-tier source hierarchy, with a proxy-derived live tier

1. **Engine metrics** (when published): authoritative, 2 s probe cadence, unchanged path.
2. **Proxy live block** (agent, per port): realtime, zero engine cooperation — in-flight requests, rolling-window decode (per-stream and aggregate), TTFT p50/p95, prefill estimate (uncontended only), requests/errors. Carried on a new **ephemeral** `llm-live` frame at the probe cadence; never persisted, never rolled up, excluded from the feed ring and journal (same rule as `net-rates` / `job-progress`, `apps/server/src/events-feed.ts:26-38`).
3. **Captured history** (server, DB): durable short-window KPI for the card's sub-labels and chart, and the fallback when the agent cannot compute the live block (capture off, agent older).

Presentation rule: the card names the source and the window, and separates **per-stream** from **endpoint aggregate** decode.

### Where the live block is computed

`CaptureProxy` already tracks per-request first/last delta timestamps and usage; add a bounded registry of open captures and a rolling list of completed ones (e.g. last 256 completions or 5 min, whichever is smaller):

- `inFlight` — open captured requests for the port (this is the engine's running + held, not separable without engine stats).
- `decodeTpsPerStream` — token-weighted mean of per-request `completion / (lastDelta − firstDelta)`.
- `decodeTpsTotal` — `Σ completion_tokens / windowSec` (the SPEED-Bench "endpoint total").
- `ttftP50Ms`, `ttftP95Ms` — true percentiles over the window (small n → nearest-rank; state n).
- `prefillTps` — `Σ (prompt − cached) / Σ prefillTime`, only when the request ran uncontended; otherwise null.
- `requests`, `errors`, `windowSec`, `source: "proxy"`.

The agent merges the block into the probe pass for the matching `proxyPort` (`apps/agent/src/main.ts:85-110` owns both maps). Workers stay detection-only.

### Server live window (durable, for labels/chart)

`GET /api/v1/usage/live?nodeId&model&windowSec=60` over raw `llm_requests` (indexes exist: `llm_requests_node_received_idx`, `llm_requests_model_idx`, `packages/db/drizzle/0010_charming_deathstrike.sql:53-54`): true `percentile_cont` p50/p95, token-weighted per-stream decode, aggregate decode, requests/errors. Bounded window (5 m–1 h), no new rollups. This gives the card a correct short window even when the agent's live block is absent, and a series for the chart.

### Presentation

- Decode tile: primary = **endpoint aggregate** (matches probe semantics), sub-label = `per stream N · M in flight` when the live block exists; when only captured history exists, label it `per request (mean)`.
- TTFT tile: `p50 / p95` with the window and n; when the window mixes prompt sizes, add the prefill rate so a 19 s TTFT on a 160 k prompt reads as prefill, not latency.
- Queue tile: `M in flight` from the live block; `—` without it (never a guessed zero).
- KV tile: `—` until the engine publishes pool usage.
- Source chip: `live · proxy` / `captured · last 60 s` / `engine`, with age.
- Chart: fall back to the captured usage series when probe history is empty.

### Engine contract (cross-repo, owner decision)

Ask dsfront for `GET /metrics` (Prometheus text) or `/stats` (JSON), no auth on loopback, with at least: `requests_running`, `requests_waiting` (held behind sessions), `slots_total`, `kv_used_bytes` / `kv_pool_bytes`, `prefill_tokens_total`, `decode_tokens_total`, `ttft_seconds` histogram, `ring_lent` 0/1. Irori then adds backend `dsgb10` (detected by `owned_by: "dsgb10"`) with a `/metrics` applier and surfaces `/health` 503 as a `ring lent` state. This is the only path to KV and true queue depth; it is a separate repository and a separate release.

### Rejected alternatives

- **Parse the engine's per-request log lines** (`serve.cpp:1650`): exact numbers, but the lines do not reach the hub today (engine is daemonized; setup log carries only driver/proxy lines), and the format is version-coupled. Rejected as a metrics contract; acceptable only as an operator-visible log.
- **Have the probe issue inference requests** to measure rates: burns GPU, perturbs the workload, and violates the probe's read-only contract.
- **DB-only rolling window as the realtime source:** bounded by the 30 s flush; fine for labels/chart, not for "now".
- **Persist the live block in `llm_snapshots`:** 2 s rows × live fields bloat the raw table and pollute rollups; the ephemeral frame matches the `net-rates` precedent.
- **Reduce `IRORI_USAGE_FLUSH_MS` globally to 2 s:** multiplies WS/DB churn fleet-wide for a card; the live block is cheaper and precise.

### ADR flags

- **ADR required:** metrics source hierarchy + the ephemeral `llm-live` frame contract (new cross-process event type, exclusion rules, schema ownership in `packages/core`).
- **ADR required:** engine stats endpoint contract (`dsgb10`/`dsfront` `/metrics` or `/stats`) — external integration boundary, versioned with the engine repo.
- No ADR for the server live endpoint or the card presentation.

---

## Phased delivery plan

### Epic — IR-322: Realtime engine metrics for metrics-less engines (Overview hero)

**Story 1 — IR-323 (P1): usage live window endpoint**
`GET /api/v1/usage/live` over raw rows: true p50/p95, token-weighted per-stream decode, aggregate decode, requests/errors; `windowSec` 300–3600; node/model filters; zod query schema.
AC: p95 equals `percentile_cont` over the window (test with a fixture); aggregate decode = Σ completion / window; 400 on bad window; no new table or rollup; query uses the existing indexes.

**Story 2 — IR-324 (P1): hero freshness and honest labels**
Refresh metrics-less heroes from the live endpoint on a short cadence (≤5 s) and on throttled `usage` SSE frames; label the true window and n; show p50 with p95; fix the "1h means up to 2h" alignment for the card (pass an explicit `since`, or label the aligned window).
AC: a completed request moves the tile within ≤10 s; the sub-label names window + source; no value for another model; probe values always win.

**Story 3 — IR-325 (P2): proxy live stats**
`CaptureProxy.liveStats(windowMs)`: in-flight registry + rolling completions; per-stream and aggregate decode, TTFT p50/p95, prefill (uncontended), requests/errors; bounded memory; fake-clock unit tests.
AC: in-flight rises/falls with open requests; rates match a fixture stream; window expiry drops old completions; no unbounded growth under 10 k requests.

**Story 4 — IR-326 (P2): `llm-live` frame**
Core schema + agent emit (per proxy port, merged into the probe pass) + hub forward + `FEED_EXCLUDED` + journal skip + web live store map.
AC: frame arrives every probe pass for a capture-on setup; absent for capture-off; never appears in `/events/recent`, the journal, or rollups; older agents simply omit it.

**Story 5 — IR-327 (P2): hero presentation**
Source chip and age; aggregate vs per-stream decode; `M in flight`; TTFT p50/p95 with n; chart falls back to the captured usage series.
AC: each state (engine / live / captured / none) renders distinctly; no mixed sources in one tile; KV stays `—` without engine data.

**Story 6 — IR-328 (P3): `dsgb10` identity and health state**
Detect `owned_by: "dsgb10"` as its own backend; read `/health` (200/503) into `engineMeta` (e.g. `ringLent`, `holdLimitS`); label the hero accordingly.
AC: the card shows `dsgb10`, not `openai-compatible`; a lent ring shows a state chip, not "starting"; no metrics are fabricated.

**Story 7 — IR-329 (P3, cross-repo dependency): engine stats contract**
ADR + contract; implement `/metrics` or `/stats` in `Picom-code/pico-dgx-ds4`; Irori applier for `dsgb10` (KV, slots, queue, counters, TTFT hist).
AC: with the endpoint present the hero shows engine-sourced KV/queue/prefill and the live tier is not used; without it, behaviour is unchanged.

Ordering: 1 → 2 (removes the reported delay with existing data), 3 → 4 → 5 (true realtime), 6 → 7 (fidelity). Version: MINOR (new API + new SSE frame), per `AGENTS.md` rule 10.

---

## Risks and open questions

1. **Decode semantic choice (owner):** aggregate endpoint tok/s (comparable to vLLM counters and to the bench's "endpoint total") or per-stream (user experience)? Recommendation: aggregate primary, per-stream secondary.
2. **Window length:** 60 s rolling is the recommendation (stable with few requests, fresh enough). 30 s is possible but noisy at low request rates.
3. **16 lanes confirmation:** the recipe's `irori.sh` is local-only (not in the public repo), so the exact `--slots` value is unverified `[INFERENCE: owner statement + SPEED-Bench c16]`. The card should show observed in-flight, not a configured slot count.
4. **KV cache:** only the engine can report pool usage (session store bytes / positions). Until then the tile stays `—`; do not estimate from context length.
5. **Prefill under concurrency:** TTFT includes queue wait, so proxy-derived prefill is only valid uncontended; label or null it otherwise.
6. **Percentile honesty at small n:** p95 over <20 requests is a max; show n or fall back to p50.
7. **Agent version skew:** `llm-live` is additive; old agents/hubs must degrade to captured history (the IR-321 path).
8. **Card noise:** the hero already carries a "no engine metrics" note; adding source/age/window must not become a second paragraph (IR-127: healthy is the absence of chrome).

---

## Overlap findings

- **IR-320 / IR-321 (Done, deployed dev-0.9.0-1):** the current fallback this document extends; no new ticket should duplicate them.
- **IR-170 (Done, IRI-079):** per-request trace timing breakdown — the live window can reuse its definitions but not its storage.
- **IR-160 (Done, IRI-069):** hub `/api/v1/metrics` Prometheus **export** (hub-side), unrelated to engine scraping; do not conflate.
- **IR-162 (Done, IRI-071):** token-ledger coverage; the captured/live decode must not feed the ledger.
- **IR-273 (Done, ADR-0021):** the `net-rates` leased high-rate frame is the precedent for an ephemeral, feed-excluded SSE stream.
- **IR-312 (To Do):** engine output no longer repeats driver lines — adjacent log work, not a dependency.
- No open ticket covers proxy-derived live metrics, the usage live window, or a dsfront metrics endpoint.

---

## Approval and tickets

Approved 2026-11-30. Created in Jira **IR** (team-managed; priority is not a create field, so priorities are labels `p1`/`p2`/`p3`):

| Ticket | Story | Priority |
|---|---|---|
| **IR-322** | Epic — live engine metrics for metrics-less engines | — |
| **IR-323** | Usage live window endpoint: true 60 s percentiles | p1 |
| **IR-324** | Hero: refresh within 5 s and label the true window | p1 |
| **IR-325** | Capture proxy live stats: in-flight + rolling window | p2 |
| **IR-326** | `llm-live` frame: agent → hub → web (ephemeral) | p2 |
| **IR-327** | Hero presentation: source, semantics, concurrency, chart | p2 |
| **IR-328** | `dsgb10` identity and ring-lent health state | p3 |
| **IR-329** | Engine stats contract for dsfront (cross-repo) | p3 |

Defaults recorded on the tickets: aggregate decode is the primary tile (per-stream secondary with observed lane count); 60 s live window; KV and true queue depth stay `—` until IR-329 lands; engine-sourced values always win over live/captured.

Implementation hand-off: use the `implement` skill per ticket, reading this document for the validated design.

