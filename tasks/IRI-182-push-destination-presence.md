# Task: IRI-182 — a finished push marks the destination as holding the model

Jira: [IR-298](https://blastersystems.atlassian.net/browse/IR-298). Research:
`tasks/research-push-source-nearest-and-remediation-display.md` (S6).

## Objective

After a push succeeds, Irori shows the destination node as holding the model
without a manual inventory refresh.

## Product manager summary

- **One-liner:** A pushed model shows as present on the node that received it.
- **User value:** No stale "needs push" after a push that worked, and no risk of pushing the same model twice.
- **Business impact:** Removes a misleading state on the Models page.
- **Success metric:** Right after a succeeded push, placement returns `present` for the destination.
- **Dependencies & constraints:** None.

## Acceptance criteria

- [x] After a push succeeds, placement shows the destination as `present` without a manual refresh.
- [x] The destination's inventory report is invalidated, so the node page re-reads it and lists the model.
- [x] A failed or cancelled push records nothing for the destination.
- [x] A destination host that resolves to no registered node is ignored without failing the settle.

## Scope

### Included

- Hub settle hook for pushes; wiring of the host resolver; tests; API doc.

### Excluded

- Changing what a push records for its source.
- A "discard partial transfer" action (owner: not ticketed).

## Implementation plan

### Files to modify or create

- `apps/server/src/jobs-service.ts` - on a succeeded push, record the model for each destination node and drop its inventory report; `dropInventory` helper shared with the source path.
- `apps/server/src/index.ts` - pass the host resolver (`nodeIdForHost`).
- `apps/server/test/network-db.test.ts` - db-backed test.
- `docs/API.md`.

### Key changes

- Destinations are resolved from the job's own `hosts`, which the hub rewrote to fabric addresses at dispatch (ADR-0024), so a destination is always a registered node's address.
- Best-effort: a lookup that fails or finds no node never fails the settle.
- The destination's store view is remembered across the reset, exactly as for the source (IRI-173).

### Test approach

- Db-backed: success with two lanes of one destination; failed and cancelled; unknown host, failing lookup, empty entry and the source's own address; no resolver.

## Plan

- [x] Understand requirements and inspect relevant code
- [x] Confirm architecture impact
- [x] Implement the smallest complete change
- [x] Add or update tests
- [x] Update documentation
- [x] Run validation

## Architecture impact

- **ADR required:** No
- **Relevant ADRs:** ADR-0024 (push hosts are fabric addresses)
- **Proposed ADR:** None

## Deployment

- **Deploy-affecting:** Yes (hub)
- **Artifact invariant:** None
- **Functional probe:** After a succeeded push, `GET /api/v1/placement?model=…` shows the destination `present`.
- **Rollback:** Revert the commit. No stored state beyond `node_models` rows, which the next inventory read reconciles.

## Validation evidence

See `docs/branches/fix/iri-182-push-destination-presence.md`.

## Review

See the pull request.

## Completion summary

- **Technical decisions:** Record presence and invalidate, rather than dispatching an inventory job on the destination: the destination may be busy, and the existing readers already rebuild a missing report.
- **Known limitations:** If the destination's model is deleted by hand before its next inventory read, placement shows it present until that read.
- **Deployment notes:** Hub only.
- **Follow-ups:** None.
