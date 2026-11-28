# Task: IRI-177 — pushes are fabric-only and start from a cabled neighbour

Jira: [IR-293](https://blastersystems.atlassian.net/browse/IR-293). Research:
`tasks/research-push-source-nearest-and-remediation-display.md` (D1, S1).

## Objective

A node-to-node push never travels over Ethernet. It runs only between two
nodes with an up fabric path, and it starts from a neighbour of the target.

## Product manager summary

- **One-liner:** Pushes always use the fabric and pick the nearest holder.
- **User value:** No more multi-hour LAN pushes; two targets on a ring are fed in parallel.
- **Business impact:** Removes the slowest transfer path and the load it puts on the management LAN.
- **Success metric:** On the dev ring, a model held by DGX-3 and DGX-4 is offered to DGX-1 via DGX-4 and to DGX-2 via DGX-3.
- **Dependencies & constraints:** Owner rule of 2026-11-28: the NAS store sync is the only model transfer allowed on Ethernet.

## Acceptance criteria

- [x] On a 4-node ring where DGX-3 and DGX-4 hold a model, placement offers DGX-1 a push via DGX-4 and DGX-2 a push via DGX-3.
- [x] A holder whose link to the target has no lane up is not offered as a source.
- [x] With no cabled holder, placement returns `sync` when the target can sync from the store, otherwise `unavailable` with a reason that names the neighbours to push to first.
- [x] The hub refuses any push job whose destination has no fabric address from the source, from every entry point, and when the topology is unavailable.
- [x] No push job is ever created with a registry (LAN) host; the `_lanHosts` retry is gone.
- [x] Two nodes on a shared switched fabric subnet can push to each other on their fabric addresses.
- [x] A setup transfer reaches a target two hops from the only holder through the node between them, when that node is also a target.
- [x] With two cabled holders, the idle one is offered first.
- [x] ADR-0024 is accepted and indexed; `docs/API.md` and `docs/SPEC.md` describe the rule.

## Scope

### Included

- Core topology helpers, hub dispatch refusal, placement route, setup-transfer wave planning, ADR-0024, docs, tests.

### Excluded

- A route label in the UI ("fabric" / "LAN"): the LAN route no longer exists.
- Automatic multi-hop relay from the Models page.
- Push throughput (IRI-180, IRI-181).

## Implementation plan

### Files to modify or create

- `packages/core/src/network-topology.ts` - `fabricHostsFor` reads switched subnets; `rankPushSources`, `fabricNeighboursOf`, `pushHoldersFor`.
- `packages/core/src/catalog.ts` - `noSourceReason` on the planner input.
- `apps/server/src/network-service.ts` - `rewritePushHosts` rewrites or refuses.
- `apps/server/src/jobs-service.ts` - no LAN retry on `unreachable`; `activeNodeIds`.
- `apps/server/src/push-remediation.ts` - LAN fallback removed.
- `apps/server/src/app.ts` - placement offers cabled holders only.
- `apps/server/src/setups-service.ts`, `apps/server/src/index.ts` - wave planning, topology dependency.
- `docs/adr/0024-pushes-are-fabric-only.md`, `docs/adr/README.md`, `docs/API.md`, `docs/SPEC.md`.

### Key changes

- The rule is enforced where every push is dispatched (`jobs.create` → `rewritePushHosts`), so no caller can bypass it. A missing topology refuses the push.
- The placement planner stays pure: callers hand it only holders with a fabric path, plus the reason when there are none.
- A remediation re-push keeps the fabric addresses whose host keys were pinned.

### Test approach

- Core: the 2026-11-27 ring capture, a lane-down link, a switched subnet, no fabric.
- Server: refusal cases and the removed LAN retry; db-gated dispatch (a refused push creates no job); setup-transfer waves and the no-topology case.

## Plan

- [x] Run the confidence-check readiness gate
- [x] Understand requirements and inspect relevant code
- [x] Confirm architecture impact
- [x] Implement the smallest complete change
- [x] Add or update tests
- [x] Update documentation
- [x] Run validation

## Architecture impact

- **ADR required:** Yes
- **Relevant ADRs:** ADR-0021 (amended), ADR-0014, ADR-0011
- **Proposed ADR:** ADR-0024 (Accepted on the owner's decision of 2026-11-28)

## Deployment

- **Deploy-affecting:** Yes (hub). No migration, no agent change.
- **Artifact invariant:** None
- **Functional probe:** `GET /api/v1/placement?model=<model held by DGX-3 and DGX-4>` shows DGX-1 via DGX-4 and DGX-2 via DGX-3; a push job DGX-4 → DGX-2 answers 409.
- **Rollback:** Revert the commit. No stored state.

## Validation evidence

See the Review section.

## Review

Filled in at the end of the branch; see `docs/branches/feat/iri-177-fabric-only-pushes.md`.

## Completion summary

- **Technical decisions:** Refusal at dispatch rather than in each caller. Readiness gate: requirements came from the owner in the research session; blast radius is push dispatch, placement and setup transfers; rollback is a revert.
- **Known limitations:** A node whose snapshot is stale looks uncabled and its pushes are refused. A later wave of a setup transfer still runs if the earlier target's push failed, and then fails in its own preflight or in modelctl.
- **Deployment notes:** Hub only.
- **Follow-ups:** IRI-182 (proposed): a finished push should mark the destination as holding the model.
