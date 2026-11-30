# feat/ir-335-hero-chart-range

**Ticket:** [IR-335](https://blastersystems.atlassian.net/browse/IR-335) (local IRI-192). Research: `tasks/research-overview-hero-chart-range.md`.

## Business context

The Overview serving hero answered "what is the engine doing right now" with a
hardcoded 60 s window whenever the engine published metrics, even though the
sidebar menu offered 30m–month. The owner asked for the chart to follow the
selected range; ADR-0029's own revisit trigger ("the 60 s live window proves
too coarse") anticipated exactly this.

## What changed

- The hero chart is range-aware: **30m** renders the 2 s probe ring over the
  last half hour, **1h/4h** render probe minute buckets, **24h/week/month**
  render probe hour buckets, and a metrics-less engine keeps the captured
  aggregate at every range. Every tier names source and window
  (`tok/s · last 30 m · engine · 2 s samples`, `… · captured`). The peak
  sub-label speaks "peak 30 m N" on the ring tier.
- Tiles (Decode/Prefill/Queue/KV/TTFT) stay 2 s live values — only the chart
  changed.
- `GET /api/v1/nodes/:id/llm/recent` accepts `windowSec` up to 1800
  (was 300); the client ring holds 900 passes (was 60) so the 30 m tier has
  the data behind it.
- ADR-0029 §Decision 5 records the range-aware chart (revised in place, still
  Proposed; owner approved the wording 2026-11-30). Version 0.12.0.

## Business rules and constraints

- One source per chart, named on the card (ADR-0029): probe buckets are
  engine truth at bucket resolution; captured data never substitutes for an
  engine that reports metrics.
- The ring read stays bounded: 5–1800 s against a 900-pass server ring, so a
  wide read can never outrun the data.

## Edge cases handled

- Short ring (< 2 passes, e.g. a 1 s-cadence node or a fresh deploy): the
  hero falls through to the minute-bucket chart; it never renders a stub.
- Old hub + new web: the 1800 s read 400s and is swallowed by the existing
  seed catch → silent bucket-chart fallback, no surfaced error.
- Skewed workstation clock: the ring window is measured against the newest
  probe's server time, not the browser clock.
- Range switches re-render without a reload; entering 30m re-seeds the ring
  so the full window is present immediately.

## Integration impact

- No agent change, no schema change. Hub-first deploy is safe in both
  directions (old web never asks for more than 60 s; new web tolerates an old
  hub). Not deploy-affecting per `docs/DEPLOYMENT.md`.

## Out of scope and follow-ups

- Hybrid ring+bucket backfill for fast-cadence rings (a 1 s cadence covers
  only 15 min of the 30 m window) — ADR-0029's standing revisit trigger.
- The captured fallback still charts the usage API's coarser range while the
  label names the menu window — pre-existing, unchanged here.

## Verification

- `pnpm typecheck`, `pnpm build` → exit 0.
- `pnpm --filter @irori/web test` → 708 passed; `pnpm --filter @irori/server
  test` → 396 passed (220 Postgres-skipped).
- New: `apps/web/test/overview-hero-chart-range-ir335.test.ts` (tier matrix,
  source lines, peak wording, wiring), `apps/server/test/llm-recent-window-ir335.test.ts`
  (1800→200, 1801→400, 5→200, abc→400, unknown node→404), live.test.ts
  900-entry ring case.
- `.agentic/bin/validate` and `.agentic/bin/docs-check --strict` → exit 0.
- Independent adversarial review (fresh read-only context): **PASS**, no
  findings.

## Changelog

- **feat(metrics): range-aware Overview hero chart (IR-335)** — the hero
  chart follows the menu range (30 m from the 2 s probe ring via a widened
  `/llm/recent` clamp and 900-pass client ring, probe buckets beyond,
  captured fallback); tiles stay 2 s live; ADR-0029 §Decision 5; version
  0.12.0.
