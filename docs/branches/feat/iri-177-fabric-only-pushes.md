# Branch: feat/iri-177-fabric-only-pushes

## Business context

On 2026-11-28 the owner pushed a 475 GiB model around the four-node ring and hit three problems in one evening. Irori always offered DGX-4 as the push source, even for a node DGX-4 is not cabled to, so that push ran over the management LAN. A push that Irori repaired by itself was shown as FAILED while its retry was running. And the number of parallel streams was fixed. Research: `tasks/research-push-source-nearest-and-remediation-display.md`.

The owner decided: a push never goes through Ethernet, the NAS store sync is the only model transfer allowed there, a push asks for its stream count, and the default is 8.

This branch carries the Irori stories, one commit per ticket.

## What changed

### IR-293 / IRI-177: pushes are fabric-only and start from a cabled neighbour (ADR-0024)

- The Models page offers a node only the holders it is cabled to, nearest first. On the ring, DGX-1 is fed by DGX-4 and DGX-2 by DGX-3, in parallel.
- With two cabled holders, the one with no running job is offered first.
- A node with no cabled holder is offered a sync from the store if it can do one. Otherwise the row says which neighbours must receive the model first.
- The hub refuses any push between two nodes with no up fabric link, whoever asks: the Models page, a setup transfer, or the API. It also refuses when it has no topology.
- The retry over the LAN when the fabric does not answer is gone. Such a push fails with its reason.
- Setup transfers chain pushes through their own targets, so a model reaches a node two hops away without leaving the fabric.

## Business rules and constraints

- A push needs an up fabric path between source and destination: a direct link with at least one lane up, or a shared switched fabric subnet with both ports up.
- A missing topology is never permission to use the LAN.
- The NAS store sync is not a push and stays on the LAN.
- One push never crosses a third node. Reaching a node two hops away takes two pushes.

## Edge cases handled

- A link with every lane down: the holder behind it is not offered, and a push on that pair is refused.
- A repaired push (ADR-0014) is re-sent on the same fabric addresses whose host keys were pinned.
- A push addressed by a fabric address of a node the source is not cabled to is refused.
- Params left over from the old LAN retry are stripped and cannot be used to get past the rule.

## Integration impact

- `GET /api/v1/placement` can return `sync` or `unavailable` where it returned `push`.
- Creating a push job can answer `409` with the fabric reason.
- No schema change, no agent change in this story.

## Out of scope and follow-ups

- IR-296 / IR-297: push throughput (move bulk data off ssh).
- IRI-182 (proposed): a finished push should mark the destination as holding the model.
- A "discard partial transfer" action for staged data on a node.

## Verification

- `IRORI_TEST_DATABASE_URL=… pnpm test`: core 162, proxy 24, db 16, web 616, agent 412, server 565 passed (2026-11-28, Docker Postgres 17).
- `pnpm build`: passed.

## Changelog

- 2026-11-28: IR-293 / IRI-177: fabric-only pushes, cabled source selection, setup-transfer waves, ADR-0024.
