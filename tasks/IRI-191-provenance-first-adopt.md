# Task: IRI-191 (IR-310) — Provenance-first ownership; external engines need an explicit Adopt

## Objective

The hub and web use the agent's provenance before model ids. An engine started outside Irori is never taken over silently; the operator adopts it.

Ticket: [IR-310](https://blastersystems.atlassian.net/browse/IR-310). Design: `tasks/research-engine-provenance.md` §D, ADR-0028.

## Acceptance criteria

- [x] The operator's scenario (GLM stopped, DeepSeek started by hand) holds in `apps/server/test/setups.test.ts` "engine provenance":
  - GLM is flagged as an engine started outside Irori, then stopped on the poll;
  - DeepSeek is not adopted silently;
  - Start on DeepSeek is refused, pointing at Adopt; Start on GLM is refused;
  - Adopt sends `setup-adopt` with the listener the hub saw and turns DeepSeek running/healthy.
- [x] An Irori-launched engine is never attributed to a sibling ("the agent's word on who launched the engine beats model ids").
- [x] `origin: unknown` behaves as IRI-187 (web legacy test; hub tests without provenance unchanged).
- [x] Adopt refuses: an old agent, a stale pass, an Irori engine, a model mismatch, a busy setup, an agent nack.
- [x] UI:
  - Running now tags "started outside Irori" and offers "Adopt into <setup>…" with an armed confirm saying Stop will run that setup's stop script;
  - a stopped setup whose model an external engine serves shows a warning banner and "Adopt…".
- [x] ADR-0028 (refines ADR-0027 decision 1), `docs/API.md`, `docs/ARCHITECTURE.md`.

## Deployment

Agent bundle (`provenance` hello capability, `setup-adopt`), hub, web. Adopt is refused on agents without the capability.
