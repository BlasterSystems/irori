# Task: IRI-178 — a self-healed push is shown as one push, not FAILED

Jira: [IR-294](https://blastersystems.atlassian.net/browse/IR-294). Research:
`tasks/research-push-source-nearest-and-remediation-display.md` (D2, S2).

## Objective

When the hub fixes a push's ssh or dependency gap and re-runs it (ADR-0014),
the owner sees one push that is being wired and then runs.

## Product manager summary

- **One-liner:** A push Irori repairs no longer looks failed.
- **User value:** No false alarm on the first push between a pair of nodes, and setup transfers finish instead of failing.
- **Business impact:** Removes a recurring "it failed but then ran" confusion and a real transfer failure.
- **Success metric:** The first push between an unwired pair shows wiring, then the running re-push, with no user action.
- **Dependencies & constraints:** Keeps ADR-0014's single guarded re-push. No schema change.

## Acceptance criteria

- [x] A push that fails only on a provisionable preflight gap shows "WIRING", not FAILED, while the hub remediates.
- [x] When the re-push is created the open sheet switches to it without user action, and the failed job's entry links to its successor.
- [x] If remediation gives up (job failed, busy, timeout), the sheet shows FAILED with that reason.
- [x] A setup transfer stage whose push is remediated continues on the re-push and settles with its result; later stages for that target are not skipped.
- [x] A second preflight failure on the re-push shows FAILED (single-shot guard unchanged).
- [x] New agent bundles print wording that does not ask for a manual retry.

## Scope

### Included

- Remediation state in hub memory, exposed on the job view; `_retryOf` on the re-push; job sheet chip, note and follow; setup-transfer stage re-key; preflight wording; docs and tests.

### Excluded

- The job SSE frame: the sheet polls the job view, which is enough for it. The jobs dock rows still show the first job as failed.
- Persisting the state across a hub restart (owner default: in memory).
- Proactive wiring before the first push (rejected in ADR-0014).

## Implementation plan

### Files to modify or create

- `apps/server/src/push-remediation.ts` - state per failed job, outcome hook, `_retryOf`, re-push waits out a busy source.
- `packages/core/src/jobs.ts` - optional `remediation` on the job view.
- `apps/server/src/app.ts`, `apps/server/src/index.ts` - serve the state; wire the outcome to the setups service.
- `apps/server/src/setups-service.ts` - a stage waits for the repair and moves to the re-push.
- `apps/web/src/models.ts`, `apps/web/src/components/ModelsView.vue` - chip, note, follow.
- `apps/agent/src/modelctl.ts` - wording.
- `docs/API.md`.

### Key changes

- The state is set to `wiring` synchronously inside the push-settle hook, before the settle event reaches the setups service, so the stage runner never sees a repaired push as failed.
- The sheet follows the re-run only for a push it watched fail. A failed job opened from history stays readable and links to the re-run.
- Every way the repair can stop now has a reason that reaches the owner.

### Test approach

- Unit tests for the remediation state machine (wiring, retried with `_retryOf`, each give-up reason, non-remediable failures, bounded memory).
- Route test for the job view field; db-gated setups test for the stage re-key and the give-up path; web tests for the chip, the polling decision and the note.

## Plan

- [x] Run the confidence-check readiness gate
- [x] Understand requirements and inspect relevant code
- [x] Confirm architecture impact
- [x] Implement the smallest complete change
- [x] Add or update tests
- [x] Update documentation
- [x] Run validation

## Architecture impact

- **ADR required:** No
- **Relevant ADRs:** ADR-0014 (kept: reactive, single guarded re-push, public key material only)
- **Proposed ADR:** None

## Deployment

- **Deploy-affecting:** Yes (hub and web). The wording rides the next agent bundle.
- **Artifact invariant:** None
- **Functional probe:** Push between a pair with no pinned host key: the sheet shows wiring, then moves to the running re-push.
- **Rollback:** Revert the commit. No stored state.

## Validation evidence

See `docs/branches/feat/iri-177-fabric-only-pushes.md`.

## Review

See the branch document and the pull request.

## Completion summary

- **Technical decisions:** State in memory, bounded to 500 jobs. The sheet polls; no new SSE frame.
- **Known limitations:** A hub restart during a repair leaves the job reading failed and a waiting transfer stage is re-run by the existing recovery. Cancelling a transfer while its push is being repaired takes effect when the repair ends: the re-run is stopped at once, or the stage settles canceled if the repair gave up. The jobs dock still lists the first job as failed.
- **Deployment notes:** Hub and web.
- **Follow-ups:** None required.
