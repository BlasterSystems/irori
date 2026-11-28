# Branch: feat/iri-177-fabric-only-pushes

## Business context

On 2026-11-28 the owner pushed a 475 GiB model around the four-node ring and hit three problems in one evening. Irori always offered DGX-4 as the push source, even for a node DGX-4 is not cabled to, so that push ran over the management LAN. A push that Irori repaired by itself was shown as FAILED while its retry was running. And the number of parallel streams was fixed. Research: `tasks/research-push-source-nearest-and-remediation-display.md`.

The owner decided: a push never goes through Ethernet, the NAS store sync is the only model transfer allowed there, a push asks for its stream count, and the default is 8.

This branch carries the Irori stories, one commit per ticket.

## What changed

### IR-293 / IRI-177: pushes are fabric-only and start from a cabled neighbour (ADR-0024)

- The Models page offers a node only the holders it is cabled to, nearest first. On the ring, DGX-1 is fed by DGX-4 and DGX-2 by DGX-3, in parallel.
- With several cabled holders, one with no running job is offered first, then the one with more lanes up.
- A node with no cabled holder is offered a sync from the store if it can do one. Otherwise the row says which neighbours must receive the model first.
- The hub refuses any push between two nodes with no up fabric link, whoever asks: the Models page, a setup transfer, or the API. It also refuses when it has no topology.
- The retry over the LAN when the fabric does not answer is gone. Such a push fails with its reason.
- Setup transfers chain pushes through their own targets, so a model reaches a node two hops away without leaving the fabric. A node that already holds the model is used before one that is still waiting for it, and when a push fails, the pushes that needed its target are skipped with the reason.

### IR-295 / IRI-179: the push asks for its parallel streams

- Clicking **Push** on the Models page opens a small prompt in the drawer: "Parallel jobs", 1 to 16, default 8. It remembers the last value used in that browser.
- The prompt says that percent progress is shown only with one job. The job sheet shows the stream count the push runs with.
- The hub checks the value for every push, whoever creates it. A value outside 1 to 16 is refused; a push with no value runs with 8.
- Setup transfers push with 8 and do not ask.

### IR-294 / IRI-178: a push Irori repairs is shown as one push

- When a push fails only because of something Irori can fix (ssh keys, a host key, rsync or modelctl missing on the destination), the job sheet shows **wiring** with a plain note, not FAILED.
- When Irori re-runs the push, the open sheet moves to the new job by itself. A failed job opened later from the history stays where it is and offers "Open the re-run".
- If the repair stops, the sheet shows FAILED with the reason: which step failed, could not start because the node stayed busy, or timed out.
- Cancelling a setup transfer while its push is being repaired stops the re-run.
- A setup transfer no longer fails its stage on such a push: the stage continues on the re-run, and the rest of that target's chain is kept.
- The preflight lines no longer say "on the next push"; they say the hub is wiring the pair and will re-run the push. On the hub's one re-run they say the repair was already tried and the failure is final.

### IR-296 / IRI-180: what limits a push (spike, partly done)

- A hub link test showed four plain TCP streams filling one lane at 100 Gb/s. A push runs at about 1.7 Gb/s per stream. The limit is on the nodes, in ssh and rsync, not on the link.
- Per-core CPU and disk write rate on the nodes were not measured: this work had no shell access to them.
- ADR-0025 is proposed with these numbers.

### IR-297 / IRI-181: an opt-in fast data path (ADR-0025, Proposed)

- With the network setting `pushTransport` set to `rsyncd`, a push keeps its control on ssh and sends the model data to a short-lived rsync daemon on the destination's fabric addresses.
- It is used only on a direct cable between two Sparks, never on a switched fabric, and the information used to verify the files stays on ssh.
- The data is **not encrypted** on that path, so it ships switched off. It also needs modelctl 0.26.0 on the source (released 2026-11-28; the agent's fallback pin is now 0.26.0).
- The job sheet says when a push ran that way.
- The modelctl side is in modelctl 0.26.0.

## Business rules and constraints

- A push needs an up fabric path between source and destination: a direct link with at least one lane up, or a shared switched fabric subnet with both ports up.
- A missing topology is never permission to use the LAN.
- The NAS store sync is not a push and stays on the LAN.
- One push never crosses a third node.
- Only the hub chooses the data transport. A value sent by a caller is dropped, and any doubt means ssh.
- A push is repaired and re-run once. A second preflight failure is final.
- The repair state is kept in hub memory. After a hub restart during a repair, the job reads as failed.
- "Jobs" on a push means the parallel rsync streams of that one transfer. The hub refuses a bad value instead of correcting it, so a caller never gets a different count than it asked for. Reaching a node two hops away takes two pushes.

## Edge cases handled

- A link with every lane down: the holder behind it is not offered, and a push on that pair is refused.
- A repaired push (ADR-0014) is re-sent on the same fabric addresses whose host keys were pinned.
- A push addressed by a fabric address of a node the source is not cabled to is refused.
- Params left over from the old LAN retry are stripped and cannot be used to get past the rule.
- A destination user that is not a plain account name is refused before it reaches ssh on the node.

## Integration impact

- The job view gains an optional `remediation` field; a re-run's params carry `_retryOf`.
- The corrected preflight wording ships with the next agent bundle. Old agents keep the old wording; the hub's matching does not depend on the changed part.

- `GET /api/v1/placement` can return `sync` or `unavailable` where it returned `push`.
- Creating a push job can answer `409` with the fabric reason.
- Creating a push job can answer `409` for a `jobs` value outside 1 to 16.
- No schema change. The agent's own fallback moves from 4 to 8 with the next agent bundle; the hub always sends the value, so old agents behave the same.

## Out of scope and follow-ups

- Raising the dev hub's modelctl pin to 0.26.0, switching `pushTransport` on, and measuring on the fleet.
- Accepting or rejecting ADR-0025.
- IRI-182 (proposed): a finished push should mark the destination as holding the model.
- A "discard partial transfer" action for staged data on a node.

## Verification

- `IRORI_TEST_DATABASE_URL=… pnpm test`: core 163, proxy 24, db 16, web 624, agent 414, server 579 passed (2026-11-28, Docker Postgres 17).
- `pnpm build`: passed.

## Changelog

- 2026-11-28: IR-297: agent fallback pin raised to modelctl 0.26.0 (released).
- 2026-11-28: Review fixes (IR-297): direct links only, corrected ADR-0025 claims, port range documented.
- 2026-11-28: IR-297 / IRI-181: opt-in `rsyncd` data transport (setting, version gate, hub decision, agent flag).
- 2026-11-28: IR-296 / IRI-180: spike results and ADR-0025 (Proposed).
- 2026-11-28: Review fixes (IR-293, IR-294): idle holder first, breadth-first waves that prefer real holders, dependent pushes skipped, cancel during a repair, real give-up reasons, re-run wording, destination user check.
- 2026-11-28: IR-294 / IRI-178: repaired pushes read as one push (wiring state, sheet follows the re-run, transfer stages re-keyed, preflight wording).
- 2026-11-28: IR-295 / IRI-179: push stream prompt (1 to 16, default 8), hub validation, setup transfers at 8.
- 2026-11-28: IR-293 / IRI-177: fabric-only pushes, cabled source selection, setup-transfer waves, ADR-0024.
