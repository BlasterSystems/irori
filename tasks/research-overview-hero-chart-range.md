# Research — Overview hero chart follows the menu range (not a locked 60 s)

**Tracker target:** Jira project **IR** (`blastersystems.atlassian.net`), local task files `tasks/IRI-<n>-<slug>.md`; the Jira ticket is created at implement time (per `docs/DEVELOPMENT_PROCESS.md` §9 and the IRI-170 precedent). Resolved from `AGENTS.md` (task convention) + `docs/PLAN.md` + existing `tasks/` names. Next free local number: **IRI-192** (highest existing is IRI-191). This document is research only; no tickets created.

**RESOLVED 2026-11-30:** owner approved ticket creation in the validation gate → **[IR-335](https://blastersystems.atlassian.net/browse/IR-335)** created (Task, High, To Do), research linked as a comment there. Local: `IRI-192`.

**Date:** 2026-11-30. **Scope:** Overview hero chart (`apps/web`), one server route validation (`apps/server`), ADR-0029 wording. **Trigger:** owner report with screenshot — the serving hero chart is labelled "DECODE LAST 60 S / PREFILL LAST 60 S" while the sidebar menu has 30m selected (Token stats shows "vs prev. 30 m"). Request: *"the chart should show info of the selected range in the menu, not the last 60s."*

---

## Summary

The Overview hero chart has two modes (`OverviewView.vue:294-302`): engines that report metrics are **pinned to a hardcoded 60 s window** built from the 2 s SSE probe ring (IR-330/IR-331), and every other engine gets the range-driven chart that already exists. The range-driven machinery — per-range probe history buckets, a captured-usage fallback, peak/granularity labels — is already implemented and already computed for engine-metrics heroes too; it is only overridden by the 60 s preference. Making the chart follow the menu range is therefore mostly a re-scoping of that preference plus honest labels, with one server-side constant (the `windowSec` clamp) to widen.

This reverses one sentence of ADR-0029 §Decision 4 ("the hero chart is the 'now' surface; its label must not say the range's window") — ADR-0029 is still **Proposed**, so it is revised in place (the precedent IR-330 set), and ADR-0029's own revisit trigger ("the 60 s live window proves too coarse or too noisy in practice") is what this request fires.

## Current state (evidence)

### What the user sees

- The hero chart legend and source line are hardcoded for the live mode: `OverviewView.vue:277` builds `heroLiveSpark(points, "last 60 s")`; `OverviewView.vue:972` renders `"tok/s · last 60 s · engine · 2 s samples"`; the aria-label hardcodes "last 60 s" (`:967`).
- `liveCharts` (IR-331) filters the 2 s SSE ring to a hardcoded `newest - 60_000` window (`OverviewView.vue:259-260`) and stores `granularity: "60s"` (`:280`).

### The mode selection is the whole bug

- `chartFor` / `chartSource` (`OverviewView.vue:294-302`): **any** process with `engineMetrics` gets the 60 s live chart whenever it exists, ignoring the menu range. `chartSource(p)` returns `"live"` first, `"history"` second, and the template switches label/legend/aria on it (`:962-973`).
- The range-driven chart is **already built for every hero process, engine-metrics ones included**: `refreshCharts` (`OverviewView.vue:314-357`) fetches `fetchLlmHistory(nodeId, range.value)` per distinct serving node, maps each hero port to its series, stores `heroSpark(points, rangeLabel.value)` with the server's granularity, and only falls to `capturedChartPoints` (range-mapped via `capturedUsageRange`, `overview.ts:189`) when the probe series is all-null and a model is known (`:334-348`). `chartFor` then throws the engine variant away.

### The data already covers every menu range

| Range (menu) | Server history source | Resolution | Retention |
|---|---|---|---|
| 30m / 1h / 4h | `llmBuckets` granularity `minute` (`history.ts:19-33` `RANGE_GRANULARITY`) | 1 min | minute buckets kept 7 d (`config.ts:40`, `runLlmRetention` mirrors the hardware knobs) |
| 24h / week / month | `llmBuckets` granularity `hour` | 1 h | hour buckets kept 90 d (`config.ts:41`) |

- `buildLlmHistory(db, nodeId, range)` returns per-port bucket series with `decodeTps`, `prefillTps`, queue, KV, TTFT p95 and a per-bucket `samples` count (`llm-history.ts:11-21`), and falls back to one-off minute buckets from raw `llm_snapshots` on a fresh deploy (`llm-history.ts:29-33`).
- LLM probe snapshots roll into those buckets from the same data the hero tiles use (`llm-rollups.ts:6-15` — averages skip nulls), so a range chart built from them is **engine truth at bucket resolution**, not the "captured-request approximation" IR-330 removed. The captured path remains only for metrics-less engines, labelled `captured` (`capturedSubLabel`, `overview.ts:229`).
- The 2 s in-memory ring holds `RING_CAPACITY = 900` passes per node (`rings.ts:3`) — **30 minutes at the default 2 s cadence** — and `recentLlm(nodeId, sinceMs)` already returns an oldest-first window (`rings.ts:46-47`). The REST route validates `windowSec` 5–300 (`app.ts:1356-1358`), which is the only thing keeping 30 m out of reach.

### Range vocabulary

- Menu options: `OVERVIEW_RANGES = 30m, 1h, 4h, 24h, week(7d), month(30d)` (`overview.ts:517-524`), persisted under `irori.range`, default 24h (`range.ts:26`). All six are valid `HistoryRange` values (`history.ts:8-10`), so `fetchLlmHistory(nodeId, range.value)` needs no mapping.
- Peak labels: `peakSubLabel` already speaks "60 s / minute / hour / day" (`overview.ts:413-419`); a 30 m wording is a one-word addition.

### Provenance of the 60 s decision

- IR-330 shipped the 60 s chart deliberately ("The hero chart uses the last 60 s at 2 s… The range selector continues to drive the lower cards"), and its research (`tasks/research-engine-metrics-realtime-chart.md` §5 Decision 4) states: "The hero chart is the 'now' surface; its label must not say the range's window." ADR-0029 §Decision 4 records the same. ADR-0029's revisit triggers include "the 60 s live window proves too coarse or too noisy in practice."
- The pre-IR-330 chart fetched minute-bucket history on range change and fell back to captured data — the exact shape this research reinstates, now with correct engine-vs-captured labelling that the old version lacked (the reason it read as "misleading").

## Gap analysis

| # | Gap | Severity | Where |
|---|---|---|---|
| 1 | Engine-metrics heroes ignore the menu range; chart pinned to 60 s | **P0** (the request) | `OverviewView.vue:259-260,277,294-302` |
| 2 | `/llm/recent` windowSec clamp 300 blocks the 30 m ring read | **P1** | `app.ts:1356-1358` |
| 3 | Live-ring seed is hardcoded to 60 s and never re-seeded on range change | **P1** | `OverviewView.vue:301-313` |
| 4 | History-mode source line says "history", not which source (engine probe buckets vs captured) — ADR-0029 requires the card to name source **and** window | **P2** | `OverviewView.vue:972`; `refreshCharts` stores granularity but not provenance |
| 5 | Peak label has no 30 m wording; live legend text hardcoded | **P2** | `overview.ts:413-419,474-476` |
| 6 | ADR-0029 §Decision 4 contradicts the new behavior | **P2** (docs) | `docs/adr/0029-engine-metrics-source-hierarchy.md` |
| 7 | `HeroChartEntry` carries no source field, so the template cannot label engine vs captured for the history path | **P3** | `OverviewView.vue:242-247` |

Not gaps: TTFT/queue/KV tiles (they are *current-value* tiles and stay 2 s-live — the request is about the chart); `llmBuckets` retention (7 d/90 d/365 d covers every menu range); the captured fallback (already range-mapped, `capturedUsageRange`).

## Proposed design

### Decision — the hero chart is range-aware; the 2 s ring is the 30 m tier

One rule for every hero process, replacing the engine-metrics override in `chartFor`/`chartSource`:

| Menu range | Chart source (engine reports metrics) | Samples | Source line |
|---|---|---|---|
| 30m | 2 s probe ring via `fetchLlmRecent(nodeId, 1800)` | 2 s | `tok/s · last 30 m · engine · 2 s samples` |
| 1h / 4h | probe minute buckets via `fetchLlmHistory(nodeId, range)` (existing `charts` map) | 1 min | `tok/s · last 1h · engine · 1 m samples` |
| 24h / week / month | probe hour buckets, same path | 1 h | `tok/s · last 24 h · engine · 1 h samples` |
| any range, metrics-less engine | captured-usage buckets (existing fallback, unchanged) | bucket | `tok/s · <range> · captured` |

- **Web (`OverviewView.vue`, `overview.ts`):**
  - `chartFor`/`chartSource`: prefer the live ring only when `range === "30m" && p.engineMetrics && liveCharts.has(key)`; otherwise the existing `charts` entry. `liveCharts` window becomes `overviewRange`-derived (30 m) instead of `60_000`.
  - `seedLiveCharts` fetches `windowSec = 1800` for the 30 m range and re-seeds when the range changes to/from 30m (watch on `overviewRange`); the SSE ring keeps appending either way.
  - `HeroChartEntry` gains `source: "engine" | "captured"`; `refreshCharts` stamps it (probe buckets → "engine", `capturedChartPoints` → "captured"); the template's source line and aria-label derive from it. Legend strings come from the chart labels (`heroSpark`/`heroLiveSpark` already embed the window, `overview.ts:454-476`).
  - `peakSubLabel` gains a "30 m" word for the ring tier (or the tier passes granularity `"minute"`; implementer's call, tests pin it).
  - Optional: downsample the 900-point ring series (~≤300 points) before `heroLiveSpark` if the labeled LensChart path is slow; measure first.
  - Clean cutover inside the touched surface: the hardcoded `60_000`, the `"last 60 s"` default and the two-mode template literal die; `heroLiveSpark(points, label)` survives parametrized.
- **Server (`app.ts`, one line + test):** widen the clamp to `windowSec > 1800` reject. The 900-entry ring bounds what can be returned regardless; slower agent cadences simply return fewer points.
- **Compat:** new web + old hub → `fetchLlmRecent(…, 1800)` 400s → the existing `seedLiveCharts` catch swallows it, `liveCharts` stays empty, `chartFor` falls through to the range-driven history chart. Old web + new hub → unchanged (old web never asks for >300).
- **ADR:** revise ADR-0029 §Decision 4 in place (it is Proposed; IR-330 set the precedent): the hero chart follows the menu range; the 2 s ring is the 30 m tier; buckets are the engine tier beyond it; every tier names source and window. ADR-0029's "the hero chart is the 'now' surface" sentence and the first revisit trigger are updated accordingly. **Flag:** this is the one decision needing owner sign-off — it reverses an explicit IR-330 research decision (rejected alternative "keep the captured proxy as primary" is unaffected; the tiles stay engine-first).

### Rejected alternatives

- **Persist 2 s probe samples to Postgres** for sub-minute resolution at long ranges: rejected — write amplification for no readable gain (a 24 h chart cannot show 43 000 points); the prior research rejected it for the same reason, and minute buckets are the durable tier ADR-0006 already establishes.
- **Captured-usage data for engine-metrics heroes at long ranges:** rejected — the hero's whole point since IR-330 is engine truth; probe buckets are engine truth at bucket resolution, so captured stays a metrics-less fallback only.
- **Keep 60 s live and add a separate range chart below the hero:** rejected — two charts answering the same question on one card; the user asked the chart to follow the menu.
- **Clamp the chart to ≤4h and grey out longer ranges:** rejected — probe hour buckets exist to 90 d retention; week/month are exactly the "is the fleet degrading" questions the hero should answer.

## Phased delivery plan

Fits **one ticket** — one PR, web + a one-line server change. No epic.

### IRI-192 / [IR-335](https://blastersystems.atlassian.net/browse/IR-335) (P1) — Overview hero chart follows the menu range

**Scope:** `apps/web/src/components/OverviewView.vue`, `apps/web/src/overview.ts`, `apps/web/src/api.ts` (doc comment only, if anything), `apps/server/src/app.ts` (clamp + test), `docs/adr/0029-…md`, `docs/CONFIGURATION.md` (agent-tooling paragraph already describes hooks — check the hero-chart sentence in the IR-330 section, if any), `CHANGELOG.md`, version (MINOR — shipped UI behavior change).

**Acceptance criteria**

- [ ] With 30m selected, an engine-metrics hero chart shows the last 30 m from the 2 s probe ring; legend reads "decode last 30 m / prefill last 30 m"; source line reads `tok/s · last 30 m · engine · 2 s samples`; the decode sub-label reads "peak 30 m N".
- [ ] With 1h/4h selected, the same hero shows probe minute buckets with a `1 m samples` source line; with 24h/week/month, probe hour buckets with `1 h samples`.
- [ ] A metrics-less engine's hero keeps the captured fallback at every range, source line naming `captured`; its label follows `capturedUsageRange`.
- [ ] Changing the menu range re-renders the hero chart without a reload, including the 30 m ↔ bucket tier switch (re-seed on entry to 30m).
- [ ] Old hub + new web: the 30 m tier silently falls back to the history chart (no error surfaced).
- [ ] `GET /api/v1/nodes/:id/llm/recent?windowSec=1800` returns the ring window; `windowSec=1801` still 400s; server test covers the new bound.
- [ ] ADR-0029 §Decision 4 revised (range-aware hero chart, tiered resolution, source-and-window naming); ADR index row updated; no SemVer-relevant product file besides the route clamp — version bump per RELEASING.md (MINOR, shipped UI change).
- [ ] The hero's Decode/Prefill/Queue/KV/TTFT tiles remain 2 s live values (unchanged); no test asserts the old "last 60 s" strings anymore.

**Test approach:** web unit tests for `chartFor`/`chartSource` per range×source matrix, `heroLiveSpark` label parametrization, `peakSubLabel` 30 m wording, seed-on-range-change; server route test for the clamp; existing IR-330 tests updated where they pin "last 60 s". Validation: `pnpm --filter @irori/web test`, `pnpm --filter @irori/server test`, `pnpm build`, `.agentic/bin/docs-check`.

**Deploy:** hub-first is safe in both directions (see compat); rollback = revert the PR. Not deploy-affecting in the `docs/DEPLOYMENT.md` invariant sense (no agent change, no schema change).

## Risks and open questions

1. **Ring coverage at 30 m is cadence-dependent** — 900 entries × 2 s = 30 min exactly, but a node probing at 5 s covers only 75 min? No — 900 × 5 s = 75 min (more), at 10 s = 150 min; a *slower* cadence covers *more* wall time. A **faster** cadence (1 s) covers only 15 min → the 30 m chart's left edge is short. Proposed: render what exists; if < 2 points fall through to the bucket chart. Open question for the owner: accept a short left edge, or backfill the missing front from minute buckets (hybrid — more code)?
2. **900-point render cost** in the labeled LensChart — needs a quick measurement; the downsampling escape hatch is in scope.
3. **Bucket averages vs now-values** — a minute/hour bucket `decodeTps` is a bucket average; the hero *tile* stays the 2 s instant. `peakSubLabel`'s existing rule ("an hour-bucket peak is a bucket average, never the instant hero value", `overview.ts:411-413`) covers the honesty requirement; the source line names the sample resolution.
4. **Engine restarts / agent gaps** leave bucket gaps — `heroSpark` draws over gaps today for the history path; the same treatment applies to the ring tier (no invented zeros).
5. **Owner intent scope** — the request names "the chart"; this research keeps the tiles live-on-2 s. If the owner actually wants *everything* (tiles too) range-averaged, that is a different, larger ticket — confirm at the validation gate. Default: chart only.

## Overlap findings

- **Jira IR:** no open issue matches hero/chart/range (searched `project = IR AND status != Done` with hero/chart/range text terms — empty result, 2026-11-30).
- **IR-330** (merged today, #173) and its stories IR-331…334 shipped the 60 s chart; none covers range-following. ADR-0029's revisit trigger is the hook this request pulls.
- **IR-327** (hero presentation) owns `heroTiles`/source naming — the source-line change here extends its rule, no conflict.
- **IR-224** owns the range store contract ("one range, two surfaces"); this adds a third consumer of the same ref — the range store itself is untouched.
- Local task files: next free number IRI-192 (IRI-191 is the highest existing).
