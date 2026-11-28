# ADR-0024: Node-to-node pushes are fabric-only

- **Status:** Accepted
- **Date:** 2026-11-28
- **Decision owners:** Owner (IR-293 research gate, 2026-11-28: "never push through ethernet"; "sync from the NAS is the only that can be from the ethernet")
- **Scope:** Push addressing and dispatch, push source selection, placement planning, setup transfer planning
- **Tags:** network, roce, transfers, jobs, placement, safety
- **Supersedes:** None
- **Amends:** [ADR-0021](0021-fleet-network-topology-and-link-tests.md), decision 6 only (push addressing). ADR-0021 stays Accepted; see the amend rule in `docs/adr/README.md`.
- **Superseded by:** None

## Context

ADR-0021 decision 6 made a push dial the destination's fabric addresses when the source and the destination share a direct link, and **otherwise keep `node.host`**, the management-LAN address. IRI-167 added a second LAN path: a fabric destination that did not answer was re-pushed once over the registry hosts.

The topology was used to address a push but never to choose its source. Sources came from the database in arbitrary order, the same list for every target (`tasks/research-push-source-nearest-and-remediation-display.md`). On the four-node ring (DGX-1 ↔ DGX-2 ↔ DGX-3 ↔ DGX-4 ↔ DGX-1), with DGX-3 and DGX-4 holding a model, both DGX-1 and DGX-2 were offered DGX-4. DGX-4 is not cabled to DGX-2, so that 475 GiB push ran over the LAN for 39 minutes before the owner cancelled it (job `ef111e95`, 2026-11-28).

The owner's rule: a push never goes through Ethernet. The store sync from the NAS is the only model transfer allowed there.

## Decision drivers

- A model push is hundreds of gigabytes. On the LAN it is slow and competes with everything else on that network.
- The rule must hold for every entry point: the Models page, setup transfers, and the generic jobs API.
- "Unknown" must not turn into a LAN push. A missing topology is not permission.
- A model must still be able to reach every node of a ring.

## Considered options

### Rank sources by adjacency, keep the LAN push as a labelled fallback

Smallest change. A node with no cabled holder would still receive the model. Rejected by the owner: the fallback is exactly the transfer the rule forbids.

### Filter sources in the web UI only

Rejected: setup transfers and the jobs API would still reach the LAN, and the rule would live in two places.

### Fabric-only, enforced at dispatch (selected)

The hub refuses any push whose destination has no up fabric path from the source, in the one function every push dispatch passes. Placement and the setup-transfer planner offer only sources that satisfy the rule.

### Automatic multi-hop relay from a single click

Pushing DGX-4 → DGX-3 → DGX-2 from one Push click. Rejected for the Models page: it leaves a full copy on a node the owner did not choose. Setup transfers get the equivalent, because every node in them is a chosen target.

## Decision

1. **A push runs only over the fabric.** A source may push to a destination only when the derived topology shows an up fabric path between them: a direct link with at least one lane up, or a switched fabric subnet both nodes sit on with their ports up. `fabricHostsFor` returns the destination's addresses on that path.
2. **The hub refuses everything else at dispatch.** `rewritePushHosts`, called from `jobs.create` for every push, rewrites the hosts to those fabric addresses or throws a dispatch error naming the two nodes. It refuses when the destination is not a registered node, when the two share no up path, and when the topology is unavailable.
3. **No LAN retry.** The `_lanHosts` / `_fabricFallback` path is removed. A fabric destination that does not answer fails with its classified preflight line. A remediation re-push (ADR-0014) keeps the fabric addresses whose host keys were pinned.
4. **Sources are chosen by the topology.** For a target, only holders with an up fabric path qualify, ordered by idle before busy, then most up lanes, then node name (`rankPushSources`). Multi-hop paths are never used for a single push.
5. **No cabled holder means no push.** Placement falls through to a `sync` from the store when the node can do one, else `unavailable` with a reason naming the neighbours that must receive the model first.
6. **Setup transfers plan in waves.** A target cabled to a holder is pushed to first and counts as a holder for the next wave, so a model reaches a node two hops away through the target between them. A node that already holds the model is preferred over one that will only hold it after its own stage. When a stage fails, the pushes that depended on its target are skipped. A target no wave reaches syncs from the store, and what is left keeps the existing last resorts.
7. **The store sync is unchanged.** `sync-local` from the NAS is not a push and stays on the LAN.

## Consequences

### Positive

- Every push uses the 200 GbE-class fabric; none competes on the management LAN.
- On a ring, two targets are fed by two different neighbours and run in parallel.
- The rule is enforced in one place and cannot be bypassed through the API.

### Negative

- A node with no store mount and no cabled neighbour holding the model has no route until a neighbour receives the model. Before, it got a slow LAN push.
- A link whose lanes are all down blocks pushes on that pair until it recovers.

### Risks and mitigations

- *The topology comes from agent snapshots; a node with a stale or missing snapshot looks uncabled.* Its pushes are refused, not rerouted. The refusal names the missing link, and the Network card shows the same topology.
- *A later stage of a setup transfer depends on an earlier target's push.* If that push fails, the dependent pushes are skipped with the reason; nothing is sent over the LAN.
- *A fleet whose agents report no fabric interfaces.* After this change every push there is refused, and there is no setting to allow LAN pushes again. Such a fleet moves models with the store sync. Rolling back is a revert of the change: nothing is stored, and no agent release is involved.
- *A switched fabric cannot prove a cable.* A shared fabric subnet with both ports up is accepted as a path; the destination is still dialled only on its fabric address.
- *The rule covers the hosts a push dials.* The job's `ssh` parameter (an alternative ssh executable on the source node) is passed through as before; no hub path sets it.

## Implementation and validation

- `packages/core/src/network-topology.ts`: `fabricHostsFor` (links and switches), `rankPushSources`, `fabricNeighboursOf`, `pushHoldersFor`.
- `apps/server/src/network-service.ts`: `rewritePushHosts` rewrites or refuses.
- `apps/server/src/app.ts`: `GET /api/v1/placement` offers each target only cabled holders.
- `apps/server/src/setups-service.ts`: wave planning.
- Tests: `packages/core/test/network-topology.test.ts` (ring capture, lane-down, switch, no fabric), `apps/server/test/network-push-iri167.test.ts` (refusals, no LAN retry), `apps/server/test/network-db.test.ts` (a refused push creates no job), `apps/server/test/setups.test.ts` (waves, no topology).
- On the dev fleet: placement for a model held by DGX-3 and DGX-4 shows DGX-1 via DGX-4 and DGX-2 via DGX-3.

## Revisit triggers

- A fleet whose nodes are not all on one fabric and need models moved between islands.
- A NAS that joins the fabric, which would make the store sync a fabric transfer too.
- Evidence that stale topology refuses pushes often enough to need a manual override.

## References

- IR-293 / IRI-177; `tasks/research-push-source-nearest-and-remediation-display.md`
- [ADR-0021](0021-fleet-network-topology-and-link-tests.md) (amended), [ADR-0014](0014-self-provisioned-push-dependencies.md), [ADR-0011](0011-per-node-cache-user-transfers.md)
