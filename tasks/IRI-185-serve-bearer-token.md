# Task: IRI-185 (IR-302) — Per-setup bearer token for Irori's engine calls

## Objective

A serving setup can hold the bearer token its engine's API requires, so Irori's health probe and benchmarks work against a token-protected engine.

Ticket: [IR-302](https://blastersystems.atlassian.net/browse/IR-302), epic [IR-300](https://blastersystems.atlassian.net/browse/IR-300). Design: `tasks/research-serve-bearer-token-and-script-args.md`, section B, and ADR-0026.

## Product manager summary

- **One-liner:** The create-serve wizard has a field for an API bearer token, and Irori uses it on its own calls to that engine.
- **User value:** A token-protected engine shows as healthy with its model, and can be benchmarked.
- **Business impact:** Unblocks the `pico-dgx-ds4` recipe on the fleet.
- **Success metric:** A token-protected setup reaches `healthy`.
- **Dependencies & constraints:** New agent bundle on the head; one additive migration; `ENCRYPTION_KEY` (already required with a database).

## Acceptance criteria

- [x] The token is stored encrypted and never returned by the API, the SSE stream, logs or the audit trail (server test reads the row and every read path).
- [x] With the token set, the probe presents it (agent test asserts the header on every probe request). Reaching `healthy` on a real token-protected engine is the deploy probe; not run here.
- [x] Benchmarks against that port receive the token (agent `benchApiKey`); the `bench-run` frame and stored config are unchanged.
- [x] Changing or clearing the token takes effect on the next probe without an agent restart (hub re-sends config; the agent replaces the probe).
- [x] An agent that predates the change keeps working (unknown field dropped by its schema).
- [x] ADR-0026 proposed and indexed.
- [x] Docs: `docs/API.md`, `docs/CONFIGURATION.md`, `docs/ARCHITECTURE.md`, `docs/SPEC.md`.

## Scope

### Included

- `setups.api_key_enc`, `apiKey` on create/patch, `apiKeySet` on reads.
- `config-update.llmPorts[].apiKey`, agent probe set and benchmark lookup.
- Wizard field, review line, setup detail line.

### Excluded

- Checking client tokens at the capture proxy.
- Exporting the token to the start/stop scripts.
- `docs/SECURITY_AUDIT.md`: the ticket named it, but that file describes how to run a security audit, not the system's secrets. The token is documented in CONFIGURATION, ARCHITECTURE and ADR-0026 instead.

## Implementation plan

### Files to modify or create

- `packages/core/src/llm.ts`, `setups.ts`, `agent-messages.ts` — `engineApiKeySchema`, fields.
- `packages/db/src/schema.ts`, `drizzle/0033_setup_api_key.sql`, journal.
- `apps/server/src/setups-service.ts`, `hub.ts`, `index.ts`, `app.ts`.
- `apps/agent/src/llm-probe-set.ts` (new), `main.ts`, `transport.ts`.
- `apps/web/src/serve.ts`, `components/ServeView.vue`.
- `docs/adr/0026-per-setup-engine-bearer-token.md`, index, docs.

### Key changes

- Write-only secret, encrypted with the ADR-0002 helpers, delivered only in `config-update`.
- A token is presented only while its setup is starting or running.
- The agent sends a token only to its own node's engine.

### Test approach

- Core contract tests; server tests against Postgres for storage, ownership and refresh; hub frame tests; agent probe-set tests including the real probe's header; web helper tests.

## Plan

- [x] Run the confidence-check readiness gate
- [x] Understand requirements and inspect relevant code
- [x] Confirm architecture impact
- [x] Implement the smallest complete change
- [x] Add or update tests
- [x] Update documentation
- [x] Run validation

## Readiness (confidence-check)

- Requirements: clear. Two questions from the research were left at their proposed defaults when the owner approved the plan: Irori presents the token (it does not check clients), and the token is not exported to scripts.
- Impact: listed above. The hub's `config-update` builder and the agent's probe wiring are the shared surfaces.
- Tests: planned per package, including leak assertions.
- Security: a new secret class — ADR-0026. Encrypted at rest, write-only, header-safe character set, loopback-only on the agent, not in any stored frame.
- Data isolation: a node's config carries only tokens of setups headed on that node (tested).
- Rollback: additive nullable column; older code ignores it.
- Deployment: see below. No red flags.

## Architecture impact

- **ADR required:** Yes.
- **Relevant ADRs:** ADR-0002, ADR-0008, ADR-0015.
- **Proposed ADR:** ADR-0026 (Proposed).

## Deployment

- **Deploy-affecting:** Yes.
- **Artifact invariant:** migration `0033_setup_api_key` recorded; the served agent bundle contains `LlmProbeSet`.
- **Functional probe:** set the token on a setup whose engine requires one; within one probe interval the setup reads `healthy` with its model; `GET /api/v1/setups/:id` shows `apiKeySet: true` and no token.
- **Rollback:** redeploy the previous image; the column is ignored and token-protected setups read `foreign` again.

## Validation evidence

- Configuration validation: process-check — see Review.
- Tests: `IRORI_TEST_DATABASE_URL=… pnpm test` with a disposable Postgres 17 — core 171, db 16, proxy 24, web 639, agent 425, server 593, all passed.
- Build: `pnpm build` passed.
- Lint: no findings in the changed files (`main` has 71 unrelated errors).
- Documentation check: API, CONFIGURATION, ARCHITECTURE, SPEC, ADR index updated.

## Review

- Correctness: covered by the tests above.
- Security (security-check result): no CRITICAL or WARNING. Checked: the token is absent from setup reads, SSE payloads (built from the same read), the audit summary (`apiKeySet` only; request bodies are not recorded), validation errors (path and message only), hub and agent log lines (`host:port` only), job and bench frames. INFO: the token crosses the agent WebSocket like the HF token; on a plain `ws://` LAN link it is not encrypted in transit (ADR-0026 risk).
- Data isolation and authorization: tokens are scoped to the head node of their setup.
- Compatibility and migrations: additive; old agents drop the field.
- Tests: added in all four packages.
- Documentation and ADRs: ADR-0026 Proposed.
- Adversarial review (`quality-review` verdict; fresh context or self-review): fresh read-only context on commit `1398035` — **approve with nits**, no BLOCK; the confidentiality claims survived. Three WARNs, all in the "which setup owns a port" rule, and five NITs. Fixed in the follow-up commit:
  - WARN 1–2 (owner could change without a config re-send; ties broken on a column every status write bumps) and WARN 3 (token still presented after stop): the rule is now "only while the setup is live", and every status write that changes liveness re-sends the head's config.
  - NIT 4–5: loopback is checked on the hub and the agent, with one shared definition.
  - NIT 6: the early patch while editing never carries the token.
  - NIT 8: a typed token is cleared when the wizard closes.
  - Not fixed: NIT 7 (a token replacement shows `apiKeySet: true → true` in the audit trail). Follow-up.
  - Reviewer's unverified points, recorded in ADR-0026: usage rows hold a hash of the token for benchmarks through the capture proxy; benchmark error text could echo a credential if an engine does. Not examined: ordering of two overlapping config-updates.
- Second adversarial review (fresh context, commits `c418722` and `22fbb5e`): `c418722` no findings; `22fbb5e` **BLOCK** on one point. The hub's existing poll-truth rule adopts a stopped setup as running when something answers its port, so the documented claim "an engine started by hand never receives the token" was false and its test did not drive that path. Resolved in the next commit by correcting the claim everywhere (ADR, API, CONFIGURATION, code comment) and testing the real path; the behaviour is kept and stated as an accepted risk in ADR-0026. Also fixed: no token while `stopping`; the config is re-sent on every status write (removes a pre-read race); loopback accepts `[::1]` and is case-insensitive. Left as unverified: ordering of overlapping config-updates; a token read failure in the hub sends the config without tokens until the next status write or hello.
- Third adversarial review (fresh context, commit `b34045d`): **approve with nits**. Fixed: a setup flipping between `starting` and `running` no longer sends a config-update each time (the previous status now comes from the in-memory mirror, read and replaced synchronously); the post-write lookup is guarded and logged; two doc nits. Still unverified: ordering of two overlapping config-updates.
- Owner decisions (2026-11-29): the ADR-0026 exposure is accepted as documented; merge, then deploy to dev.
- Residual risks: not yet exercised against a real token-protected engine. The token goes to whatever answers the setup's port on its head while the setup is starting or running (ADR-0026).

## Completion summary

- **Technical decisions:**
  - A token is presented only while its setup is starting or running. A setup adopted on poll truth counts as running.
  - The agent drops a token when its environment redirects the port to another host, and benchmarks get one only for loopback.
  - The probe wiring moved out of `main.ts` into `LlmProbeSet` so it can be tested.
- **Known limitations:** the operator enters the token in the engine's configuration and in the setup; a duplicated setup does not inherit it.
- **Deployment notes:** update head agents; tokens take effect on the next config-update.
- **Follow-ups:** a non-secret "token replaced" marker in the audit trail; client authentication at the capture proxy and token export to scripts, if wanted (ADR-0026 revisit triggers).
