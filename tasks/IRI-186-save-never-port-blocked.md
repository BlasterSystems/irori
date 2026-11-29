# Task: IRI-186 (IR-304) — Saving a setup never checks the port; Start does

## Objective

Several setups may describe one head port. Saving one must never be refused because a sibling is serving; only starting is.

Ticket: [IR-304](https://blastersystems.atlassian.net/browse/IR-304), epic [IR-303](https://blastersystems.atlassian.net/browse/IR-303). Design: `tasks/research-setup-port-ownership-by-model.md` §A, ADR-0027.

## Acceptance criteria

- [x] Create/patch onto a port held by a live sibling succeeds (`setups.test.ts` "saves any number of setups on one head port").
- [x] Start still refuses while a live sibling holds the port and names it; it also refuses an engine no setup accounts for, and adopts one serving its own model.
- [x] Wizard: the port note is informational (no `is-invalid`, no error class) and repeated on Review; Save stays enabled.

## Scope

Included: `setups-service.ts` create/patch/start, `ServeView.vue` port note, `serve.ts` `portClashMessage` wording, `docs/API.md`.
Excluded: changing the one-live-engine-per-port rule.

## Validation evidence

`pnpm build` ok; `pnpm test` with the test database: core 176, proxy 24, db 16, web 642, agent 425, server 596, all passing.

## Review

Shipped with IRI-187/188 in PR #167; security check PASS. The adversarial review verdict is recorded on the PR.
