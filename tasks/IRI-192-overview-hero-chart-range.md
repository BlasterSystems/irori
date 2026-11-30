# Task: IRI-192 — Overview hero chart follows the menu range (IR-335)

**Tracker:** [IR-335](https://blastersystems.atlassian.net/browse/IR-335) (Task, High, In Progress, assigned Bruno Pires).
**Research:** `tasks/research-overview-hero-chart-range.md` (validated 2026-11-30).
**Local number:** IRI-192.

## Objective

The Overview serving-hero chart is pinned to a hardcoded 60 s window whenever the engine
reports metrics, regardless of the sidebar range. The chart must follow the **selected
range**: 30m → 2 s probe ring (`/llm/recent?windowSec=1800`, clamp widened 300→1800);
1h/4h → probe minute buckets; 24h/week/month → probe hour buckets; metrics-less engines
keep the captured fallback at every range. Every tier names source and window per
ADR-0029. Tiles stay 2 s live values.

## Product manager summary

- **One-liner:** make the hero chart range-aware with tiered sample resolution.
- **User value:** the hero answers the selected question ("is the fleet degrading over
  the week?") instead of only the last 60 s.
- **Business impact:** honest long-range engine telemetry on the primary surface.
- **Success metric:** with 30m selected the hero legend reads "decode last 30 m" and the
  source line names `2 s samples`; longer ranges name bucket samples.
- **Dependencies & constraints:** ADR-0029 revision (still Proposed, IR-330 precedent);
  owner sign-off on ADR wording at implement time.

## Acceptance criteria

- [ ] 30m selected → engine hero shows the last 30 m from the 2 s ring; legend
      "decode last 30 m / prefill last 30 m"; source line
      `tok/s · last 30 m · engine · 2 s samples`; decode sub-label "peak 30 m N".
- [ ] 1h/4h → probe minute buckets with `1 m samples` source line; 24h/week/month →
      probe hour buckets with `1 h samples`.
- [ ] Metrics-less engine keeps the captured fallback at every range, labelled `captured`.
- [ ] Range change re-renders the chart without reload, including the 30m ↔ bucket
      tier switch (ring re-seeded on entry to 30m).
- [ ] Old hub + new web: the 1800 s read 400s → silent fallback to the bucket chart.
- [ ] `windowSec=1800` accepted by `/llm/recent`; `1801` still 400s; server test covers
      the bound.
- [ ] ADR-0029 revised in place (range-aware hero chart, tiered resolution, updated
      revisit trigger) + index row updated; SemVer MINOR with CHANGELOG entry.
- [ ] Tiles remain 2 s live; no test pins the old "last 60 s" strings.

## Scope

### Included

- `apps/web/src/components/OverviewView.vue` — re-scope the engine-metrics override to
  the 30m range; stamp chart entries with their source; ring window 30 m; re-seed on
  30m entry; source line + aria-label from the entry.
- `apps/web/src/overview.ts` — `rangeWindowLabel`, `heroChartSourceLine`,
  `peakSubLabel` "30m" wording, `heroLiveSpark` parametrized label.
- `apps/web/src/live.ts` — client ring capacity 60 → 900 entries (**required**: the
  research missed that the client store truncated to 60 entries = 2 min, which would
  make the 30m tier show only the last 2 minutes).
- `apps/web/src/api.ts` — `fetchLlmRecent` default window 1800 + doc comment.
- `apps/server/src/app.ts` — `windowSec` clamp 300 → 1800 (ring holds 900 passes, so
  30 m is the natural bound).
- `apps/server/test/llm-recent-window-ir335.test.ts` — new bound test.
- Web tests: source-line/window helpers, peak sub-label, ring capacity, no "last 60 s".
- `docs/adr/0029-engine-metrics-source-hierarchy.md`, `docs/adr/README.md`,
  `docs/API.md` (llm/recent paragraph), `docs/CONFIGURATION.md` (hero-chart sentence),
  `CHANGELOG.md`, version 0.11.0 → 0.12.0.

### Excluded

- Tiles (they stay 2 s live).
- Persisting 2 s samples to Postgres (rejected in research).
- Hybrid ring+bucket backfill for short rings (< 2 points falls through to buckets;
  a 1 s-cadence node's ring renders what exists).

## Implementation plan

### Files to modify or create

As above.

### Key changes

- `liveCharts` computed gates on `range.value === "30m"`, windows the ring to 30 m
  (`1_800_000` ms), labels `last 30 m`, granularity `30m`, source `engine`; off-30m it
  is empty so `chartFor`/`chartSource` fall through to the bucket chart with no
  per-function range checks.
- `HeroChartEntry` gains `source: "engine" | "captured"`; `refreshCharts` stamps it
  (probe buckets → engine, captured → captured).
- Source line helper names source + window + sample resolution; captured has no
  samples clause.
- Server clamp `windowSec > 1800` rejects; error message updated.

### Test approach

- Web: `rangeWindowLabel` matrix, `heroChartSourceLine` matrix, `peakSubLabel("30m")`,
  ring capacity 900 (live.test.ts), source-text assertions (no "last 60 s", gate
  present), existing IR-330 pin updated.
- Server: `GET /llm/recent?windowSec=1800` → 200, `1801` → 400, `5` → 200.
- Validation: `pnpm --filter @irori/web test`, `pnpm --filter @irori/server test`,
  `pnpm build`.

## Plan

- [x] Run the confidence-check readiness gate
- [ ] Understand requirements and inspect relevant code
- [ ] Confirm architecture impact
- [ ] Implement the smallest complete change
- [ ] Add or update tests
- [ ] Update documentation
- [ ] Run validation

## Architecture impact

- **ADR required:** Yes — ADR-0029 revision (already Proposed; revised in place per the
  IR-330 precedent, owner sign-off at implement time).
- **Relevant ADRs:** ADR-0029 (source hierarchy), ADR-0006 (bucket tiers, implicit).
- **Proposed ADR:** ADR-0029 §Decision revision (in place).

## Deployment

- **Deploy-affecting:** No (no agent change, no schema change; hub-first safe in both
  directions — new web + old hub 400s silently into the bucket chart).
- **Artifact invariant:** None
- **Functional probe:** None
- **Rollback:** Revert the PR.

## Validation evidence

- Configuration validation: `.agentic/bin/validate` → exit 0, "Configuration validation passed".
- Tests: `pnpm --filter @irori/web test` → 77 files / 708 tests passed; `pnpm --filter @irori/server test` → exit 0, 396 passed / 220 skipped (Postgres-gated). Touched files re-run after the review-nit comment fix: 3 files / 35 tests passed.
- Build: `pnpm build` → exit 0 (all 7 projects; `pnpm typecheck` exit 0 first).
- Documentation check: `.agentic/bin/docs-check --strict` → exit 0, "No heuristic documentation gaps detected".

## Review

- Correctness: verified by the full web+server suites and the new matrix tests (tier gating, short-ring fallthrough, seed-on-30m-entry, aria/source-line wiring, clamp bounds).
- Security (security-check result): **PASS (no CRITICAL findings)**. Checked the diff for secrets (none), injection (`windowSec` is `Number`-coerced, `Number.isFinite`-guarded, used only in arithmetic — no query/path/shell construction), authorization (`/llm/recent` keeps the hub's dashboard-read pattern — no per-endpoint auth, like `/llm` and `/llm/history`; unchanged), data isolation (node-scoped by uuid param; the widened clamp exposes at most the same per-node 900-pass ring `/llm/history` already serves), and numbers (NaN/negative/over-max rejected). INFO: the endpoint remains unauthenticated like all dashboard read routes — pre-existing pattern, no new boundary.
- Data isolation and authorization: node-scoped read via `parseUuidParam` + `store.get` 404, unchanged.
- Compatibility and migrations: no schema change; old hub + new web → 400 silently caught → bucket chart; old web + new hub → 60 is inside 5–1800. Rollback = revert.
- Tests: new `apps/server/test/llm-recent-window-ir335.test.ts`, `apps/web/test/overview-hero-chart-range-ir335.test.ts`, live.test.ts ring-capacity case; ir327 peak pin updated 60s → 30m.
- Documentation and ADRs: ADR-0029 §Decision 5 (range-aware chart) + revised revisit trigger + references; index row updated; docs/API.md llm/recent; docs/CONFIGURATION.md hero paragraph; CHANGELOG 0.12.0. Owner approved the ADR wording in-session (2026-11-30).
- Adversarial review (`quality-review` verdict; fresh context or self-review): **PASS** — independent read-only reviewer agent (fresh context, diff + AC only), 10 verified claims survived, zero BLOCK/finding; two below-the-bar notes (a comment wording, since fixed; a pre-existing captured-window label mismatch listed under residual risks).
- Residual risks: (1) a node probing faster than 2 s covers less than 30 min in 900 passes → the 30 m chart's left edge is short (documented as ADR-0029's standing revisit trigger; hybrid bucket backfill deferred); (2) pre-existing: the captured fallback charts the usage API's coarse range while the label names the menu window — unchanged by this PR, visible via the chart legend.

## Completion summary

- **Technical decisions:** the ring tier exists only at 30m (the `liveCharts` computed returns empty otherwise, so `chartFor`/`chartSource` need no per-call range checks); the client ring was widened 60 → 900 entries (`LLM_RING_CAPACITY`) — the research missed that the client store truncated to 2 min, which would have made the 30 m tier show only the last 2 minutes; captured entries keep their pre-existing "hour" granularity (out of scope to correct).
- **Known limitations:** fast-cadence rings cover < 30 m; captured label/data window mismatch (pre-existing).
- **Deployment notes:** not deploy-affecting; hub-first safe in both directions; rollback = revert.
- **Follow-ups:** optional hybrid ring+bucket backfill; captured-window label accuracy (separate ticket if wanted).
