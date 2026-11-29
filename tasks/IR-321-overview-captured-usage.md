# Task: Overview shows captured request metrics for an engine that publishes none

Ticket: [IR-321](https://blastersystems.atlassian.net/browse/IR-321). Sprint: IR Sprint 6.

## Objective

When an engine publishes no metrics, the Overview fills what it can from the capture proxy's request records: Decode and TTFT p95 on the hero card, and the Token stats totals.

## Product manager summary

- **One-liner:** The Overview shows speed and token use for engines that have no metrics endpoint, from the requests Irori already captures.
- **User value:** The DeepSeek recipe (no `/metrics`) gets the same at-a-glance numbers as vLLM setups without patching the upstream recipe.
- **Business impact:** Any metrics-less engine behind the capture proxy is observable on the landing page.
- **Success metric:** With the DeepSeek setup serving traffic, its hero shows Decode and TTFT p95, and Token stats shows totals.
- **Dependencies & constraints:** Builds on IR-320 (same hero code). Requires the setup's capture proxy. Web only.

## Acceptance criteria

- [ ] A detected engine with no metrics shows Decode and TTFT p95 from captured requests on its head node and model over the last hour, labelled as captured.
- [ ] Queue and KV cache stay empty for such an engine.
- [ ] An engine with metrics is unchanged: probe values win and captured data is never mixed in.
- [ ] Token stats falls back to captured totals (generated, prompt, cached, cost) when the ledger has no tokens in range and captured requests exist; the chip names the source and window.
- [ ] When the ledger has tokens, Token stats is unchanged.
- [ ] A captured-usage fetch failure leaves the card as it is today.
- [ ] Unit tests cover fallback selection, range mapping and tile values.

## Scope

### Included

- Hero Decode and TTFT p95 from `GET /api/v1/usage/overview?range=1h&nodeId=&model=`.
- Token stats fallback from `GET /api/v1/usage/overview?range=<mapped>` (fleet).

### Excluded

- Prefill speed, queue and KV cache for metrics-less engines (the proxy cannot measure them).
- Deltas against the previous window for the captured fallback (the usage API has no offset).
- Any hub, agent or schema change.

## Implementation plan

### Files to modify or create

- `apps/web/src/overview.ts` - `capturedUsageRange`, `heroWithCaptured`.
- `apps/web/src/tokens-data.ts` - `capturedTokenTotals`, `pickTokenSource`.
- `apps/web/src/components/OverviewView.vue` - fetches and wiring.
- `apps/web/test/overview-captured-usage-ir321.test.ts` - unit tests.
- `docs/` - Overview behaviour note if a page documents the hero or Token stats.

### Key changes

- Overview ranges 30m/1h map to usage 1h, 4h/24h to 24h, 7d and 30d to themselves; labels show the window actually used.
- The hero fetch runs on the cards timer for detected metrics-less heroes only.

### Test approach

- Vitest unit tests on the pure helpers.

## Plan

- [x] Run the confidence-check readiness gate
- [x] Understand requirements and inspect relevant code
- [x] Confirm architecture impact
- [ ] Implement the smallest complete change
- [ ] Add or update tests
- [ ] Update documentation
- [ ] Run validation

## Readiness (confidence-check)

- Requirements: clear after the owner chose the Irori-side fallback over a recipe patch (2026-11-29).
- Blast radius: Overview hero tiles and Token stats card. Reads an existing endpoint already used by the Usage pages.
- Security and data isolation: reads aggregate counts the page's users can already see on the Usage pages; no new endpoint.
- Rollback: revert the commit.
- Result: ready.

## Architecture impact

- **ADR required:** No
- **Relevant ADRs:** ADR-0008 (capture proxy) as the data source; unchanged.
- **Proposed ADR:** None

## Deployment

- **Deploy-affecting:** No (web bundle only)
- **Artifact invariant:** None
- **Functional probe:** Overview with the DeepSeek setup serving shows Decode and TTFT p95 on its hero, and Token stats with "captured" in the chip.
- **Rollback:** Revert the commit.

## Validation evidence

- Configuration validation: process-check PASS (0 problems; provider-neutral hits only in older files this branch does not touch).
- Tests: `IRORI_TEST_DATABASE_URL=… pnpm test` with Postgres 17 in Docker, all packages passed (core 179, proxy 24, db 16, web 674, agent 450, server 605). After the review fixes, `apps/web` `vitest run`: 75 files, 679 tests.
- Build: `pnpm build` exit 0; after the review fixes `vue-tsc` clean and `vite build` passed.
- Documentation check: no gaps. `CHANGELOG.md` 0.9.0 and `docs/CONFIGURATION.md` updated; API, spec and architecture docs do not describe the Overview cards.
- Live check (2026-11-29): this branch's web against the dev hub, DeepSeek setup serving, 30m range. Hero: Decode 102 tok/s "captured · last 1h", TTFT p95 518 ms, "openai-compatible", no STARTING chip. Token stats: "captured · proxy requests · last 1h", 3.0M tokens, cache hit 98.7%.

## Review

- Correctness: probe values always win; captured values apply only to a detected metrics-less engine with the same model; Token stats never sums the two sources.
- Security (security-check result): PASS. Reads an existing endpoint; the engine-supplied model id is encoded by URLSearchParams; text renders through escaped interpolation.
- Data isolation and authorization: no new endpoint; the same aggregates are on the Usage pages.
- Compatibility and migrations: none. Web only.
- Tests: `apps/web/test/overview-captured-usage-ir321.test.ts` (helpers, range mapping, review regressions).
- Documentation and ADRs: no ADR needed (no new boundary or durable decision).
- Adversarial review (`quality-review` verdict; fresh context or self-review): fresh read-only context, PASS WITH FINDINGS, no BLOCK. Fixed: captured totals shown under another range's label; old model's values after a model swap; "captured" claimed over empty tiles; overlapping refreshes. Recorded as limitations: model-name mismatch between probe and client, hour-aligned window.
- Residual risks: see limitations.

## Completion summary

- **Technical decisions:** Re-scoped by the owner from a recipe patch to an Irori-side fallback. The hero window is fixed at the last hour; Token stats maps the Overview range to the narrowest covering usage range and labels it.
- **Known limitations:** Clients that name the model differently from the engine's `/v1/models` id are not matched. "last 1h" covers one to two hours (hour-aligned buckets). A mixed fleet (some engines with counters) shows only the ledger in Token stats. The hero chart shows probe history only.
- **Deployment notes:** Web bundle only; deploy through `deploy-dev` when asked. Version 0.9.0.
- **Follow-ups:** Usage buckets keyed by setup or port so captured figures match an engine exactly; hide the empty hero chart for metrics-less engines.
