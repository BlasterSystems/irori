# Branch: fix/iri-182-push-destination-presence

## Business context

On 2026-11-28 a push from DGX-4 to DGX-1 succeeded, and more than two hours later the Models page still offered to push the same model to DGX-1. Irori only learned what a node holds from that node's own inventory read, and a push never triggered one for the node that received the model.

## What changed

### IR-298 / IRI-182: a finished push marks the destination as holding the model

- When a push succeeds, the hub records the model for the node that received it, so the Models page shows it as present straight away.
- The hub also drops that node's cached inventory, so the node page re-reads it and lists the model.

## Business rules and constraints

- Only a succeeded push changes anything for the destination. A failed or cancelled push leaves it as it was.
- The destination's next inventory read remains the ground truth and corrects the record either way.

## Edge cases handled

- A push that dials two lanes of one node records that node once.
- A destination address that belongs to no registered node, or a lookup that fails, is ignored; the push still settles as succeeded.

## Integration impact

- No API shape change. `GET /api/v1/placement` returns `present` for a destination sooner than before.

## Out of scope and follow-ups

- A "discard partial transfer" action for staged data on a node.

## Verification

- `IRORI_TEST_DATABASE_URL=… pnpm test` (Docker Postgres 17): core 163, proxy 24, db 16, web 624, agent 414, server 580 passed (2026-11-28). `pnpm build` passed.

## Changelog

- 2026-11-28: IR-298 / IRI-182: a succeeded push records the model for its destination and invalidates that node's inventory.
