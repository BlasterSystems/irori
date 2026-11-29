# Task: IRI-189 (IR-308) — Agent reports listener identity and origin per probed port

## Objective

The agent tells, as fact, whether Irori launched the engine on each probed port and which setup it belongs to.

Ticket: [IR-308](https://blastersystems.atlassian.net/browse/IR-308), epic [IR-307](https://blastersystems.atlassian.net/browse/IR-307). Design: `tasks/research-engine-provenance.md`, ADR-0028.

## Acceptance criteria

- [x] An engine in a setup's scope unit reads `origin: irori` with that setup id (`provenance.test.ts`, "decideOrigin").
- [x] A daemonized or Docker engine reads `irori` through the listener recorded when the start first answered. The record persists and survives an agent restart while the process lives (`setups.test.ts` IRI-189).
- [x] A hand-started engine on the port reads `external`, even with the same model; a hand restart (new pid or start time) also flips it to `external`.
- [x] The fd scan runs only when the socket inode changes (resolver test counts the scans).
- [x] No command line or environment leaves the node (snapshot carries pid, start time, inode, scope, container only).
- [x] No listener resolved (or a non-loopback target) reads `unknown`; older agents parse as `unknown`.
- [x] The hub sends `servePort` on `setup-start`.

## Deployment

Agent bundle, hub and web. No migration. Wire fields are optional and default to `unknown`.
