# Task: IRI-183 — Register and Resume send the store name

Jira: [IR-299](https://blastersystems.atlassian.net/browse/IR-299). Research:
`tasks/research-register-local-repo-selector-hidden-links.md`.

## Objective

Register and Resume transfer on the node page work for a cache entry whose
model is in the store, on a mount that hides the store's symlinks.

## Product manager summary

- **One-liner:** Register and Resume transfer send modelctl the store name instead of the repository id.
- **User value:** Register works on the Sparks; no shell session to adopt a model that is already on disk.
- **Business impact:** Removes a dead action from every Spark's node page.
- **Success metric:** Register for `incoai/GLM-5.3-Flash-DFlash2` on DGX-4 succeeds on dev.
- **Dependencies & constraints:** modelctl 0.25.1 or newer on the node (the pin is already there). None blocking.

## Acceptance criteria

- [x] One store match: `register-local` and `sync-local` params carry the store name.
- [x] Several matches: one action per store name, no automatic pick.
- [x] No match with a known store view: no action, and the row says the repository is not in the store.
- [x] Unknown store view: the repository id is still sent.
- [x] A succeeded `register-local` records the store name for the node, and records nothing when `name` is a repository id.
- [x] `docs/API.md` and `CHANGELOG.md` updated.
- [ ] On dev: Register for `incoai/GLM-5.3-Flash-DFlash2` on DGX-4 succeeds (after a deploy; not part of this change).

## Scope

### Included

- Web: resolve the cache entry's repository to store names; actions and row note; tests.
- Hub: no node-model row for a repository id; test.
- API doc and changelog.

### Excluded

- The agent and the job kinds.
- modelctl's own repository lookup (follow-up in the modelctl repository).
- A hub-side rewrite of repository ids sent by direct API callers.

## Implementation plan

### Files to modify or create

- `apps/web/src/inventory.ts` - `orphanRowsFor` takes the store view and returns `storeNames`; new `orphanActionsFor`, `orphanStoreNote`; `registerCopy` / `resumeCopy` name the store model.
- `apps/web/src/components/NodeDetail.vue` - the row renders one button per action and the store note.
- `apps/server/src/jobs-service.ts` - skip the `node_models` insert for a repository id.
- `apps/web/test/inventory.test.ts`, `apps/server/test/job-events.test.ts` - tests.
- `docs/API.md`, `CHANGELOG.md`.

### Key changes

- A row's `storeNames` is `null` when the node reports no store or a store with no models, `[]` when the repository isn't listed, else the sorted names.
- Repositories compare without case, as the agent's orphan scan does.

### Test approach

- Unit tests on the pure helpers for each of the four store-view cases, for Register and Resume.
- A hub test with the database for the settle of both kinds with a repository id.

## Plan

- [x] Run the confidence-check readiness gate
- [x] Understand requirements and inspect relevant code
- [x] Confirm architecture impact
- [x] Implement the smallest complete change
- [x] Add or update tests
- [x] Update documentation
- [x] Run validation

Readiness (2026-11-29): requirements clear from the research; three source
files; unit and database tests planned; no new input reaches a command (the
store name comes from the node's own report and modelctl validates it); no
tenant scoping involved; rollback is a revert; no red flag.

## Architecture impact

- **ADR required:** No
- **Relevant ADRs:** ADR-0012 (register without transfer), ADR-0004 (the store is modelctl's)
- **Proposed ADR:** None

## Deployment

- **Deploy-affecting:** Yes (web and hub; no agent bundle, no schema change)
- **Artifact invariant:** the hub image tag reported by `GET /api/v1/version` is the deployed dev tag.
- **Functional probe:** Register `incoai/GLM-5.3-Flash-DFlash2` on DGX-4 from the node page; the job's params carry `name: "glm-5.3-flash-dflash2"` and it succeeds.
- **Rollback:** revert the commit and redeploy.

## Validation evidence

- Configuration validation: process-check passed (see Review).
- Tests: `IRORI_TEST_DATABASE_URL=… pnpm test` against Docker Postgres 17 (2026-11-29): core 163, proxy 24, db 16, web 630, agent 414, server 583 passed, none skipped.
- Build: `pnpm build` passed.
- Documentation check: `docs/API.md` and `CHANGELOG.md` updated; no ADR, architecture or deployment document affected.

## Review

- Correctness: the four store-view cases are covered by tests for Register and Resume; no other caller dispatches either kind with a repository id (checked `setups-service.ts` and `ModelsView.vue`).
- Security (security-check result): no finding. The store name comes from the node's own report, travels in the `name` param that already accepted any string, and reaches modelctl as one argv element (no shell); modelctl validates it. No new route, permission or input. No full security audit.
- Data isolation and authorization: not affected; same routes and job kinds.
- Compatibility and migrations: no schema change. Reports from older agents and nodes without a store keep the previous behaviour.
- Tests: see above.
- Documentation and ADRs: API doc and changelog; no ADR.
- Adversarial review (`quality-review` verdict; fresh context or self-review): PASS WITH FINDINGS, fresh read-only context (2026-11-29). Finding 1: a node's store view can miss a model the store holds, so "not in the store" overstated it; the note now names the node's view and the refresh. Finding 2: the hub test is database-gated; it was run against Postgres (see Tests).
- Residual risks: a node whose view misses a store model (unreadable manifest in a scan, stale catalog) offers no action for that entry until a refresh lists it. Not verified: how a modelctl older than 0.25.1 treats a store name on a hidden link; the fleet is on 0.26.0.

## Completion summary

- **Technical decisions:** resolve in the web, where the choice between several store names can be shown; the hub only refuses to record a repository id.
- **Known limitations:** a direct API caller that sends a repository id still gets modelctl's error on a mount that hides links. A node whose report predates a new store model shows "not in the store" until its inventory is refreshed.
- **Deployment notes:** web and hub only.
- **Follow-ups:** modelctl repository-id lookup through the update journal (modelctl repository).
