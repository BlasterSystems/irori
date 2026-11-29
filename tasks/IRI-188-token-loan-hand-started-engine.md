# Task: IRI-188 (IR-306) — Token loan for a hand-started token-protected engine

## Objective

An engine started by hand behind a token answers 401, so its model cannot be read and no setup can adopt it. Lend the token of a stopped setup declaring that port to the probe until the setup adopts the engine.

Ticket: [IR-306](https://blastersystems.atlassian.net/browse/IR-306). ADR-0027 amends ADR-0026 §5.

## Acceptance criteria

- [x] A loan is made only when no live setup on the port presents a token (and any live one is not healthy) and the engine there has an unreadable model. The lender is the newest stopped or failed setup with a token on that port.
- [x] The loan is sticky while the engine answers. It ends on adoption, when the engine goes away, or when the lender is removed. Every change re-sends the head's config (tick-driven).
- [x] A token never goes to another port; a stopping setup presents none (existing tests kept).
- [x] ADR-0027 written and indexed; `docs/CONFIGURATION.md` updated.

## Deployment

Hub, web and agent (probe clears a stale model). No migration. The loan state lives in hub memory and is rebuilt on the first tick after a restart; update the agent on every head.

## Review

PR #167. Security INFO: while the setup is stopped, a local process that binds the port and answers 401 could receive the token. That is narrower than the ADR-0026 adoption path it replaces.
