# ADR-0026: A serving setup may hold a bearer token for Irori's own calls to its engine

- **Status:** Proposed
- **Date:** 2026-11-29
- **Decision owners:** Owner. The plan was approved in the IR-300 research session of 2026-11-29; acceptance of this record is pending the first token-protected engine on the fleet (IR-302).
- **Scope:** Serving setups schema, hub-to-agent config-update, agent LLM probe and benchmarks, secrets at rest
- **Tags:** serving, setups, security, secrets, agent, probe, benchmarks, schema
- **Supersedes:** None
- **Superseded by:** None

## Context

Some engines protect their OpenAI-compatible API with a bearer token. Irori calls that API itself in two places, both on the head agent: the LLM probe that drives setup health, and the benchmarks. Both could already send `Authorization: Bearer`, but nothing stored a token or delivered one to the agent.

Without a token the probe gets a 401 on `/v1/models`. It still sees that an engine is there, but it cannot read the model id, so the setup reads `foreign` and never `healthy`, and benchmarks fail.

A token is a credential for the engine. Until now the hub held three kinds of secret: SSH credentials and agent tokens (encrypted at rest, ADR-0002) and the global HF token (settings row, sent to agents in `config-update`, IRI-019). This is a fourth kind, one per setup, and it leaves the hub for a node.

## Decision drivers

- A token-protected engine must be supervised and benchmarked like any other.
- The token must not be readable back through the API, the event stream, logs or the audit trail.
- It must not land in any place the hub stores and shows: job params, bench configs, job output.
- Changing it must not need an agent restart.
- One engine answers a port; two setups may describe the same port while stopped.

## Considered options

### Option 1: reuse the setup's env exports

Put the token in an env export and let the script and Irori share it. No new field. But env exports are plain: returned by every setup read, written to the audit summary, and persisted in the agent's run-state file. Rejected.

### Option 2: one global token in hub settings

Mirrors the HF token exactly. But each recipe sets its own token, and a global one would be sent to every engine on every node, including engines that have nothing to do with it. Rejected.

### Option 3: send the token in the frames that need it

Add it to `bench-run` and to a new probe frame. Bench configs are stored with the run and shown in the UI, so the token would have to be stripped at every storage and display site. Rejected.

### Option 4: a per-setup write-only token, delivered in config-update

Store an encrypted token on the setup row. The hub adds it to the head node's probe assignment for that port in `config-update`. The agent keeps it in memory and uses it for the probe and for benchmarks against that port.

## Decision

Option 4.

1. **Storage.** `setups.api_key_enc` holds an AES-256-GCM envelope under `ENCRYPTION_KEY` (the ADR-0002 helpers). Null means no token. Without the hub key a token cannot be saved; it is never stored in the clear.
2. **Write-only.** Create and patch accept `apiKey` (a string replaces, `null` clears, absent keeps). Every read exposes only `apiKeySet`. The token is not in SSE events, the audit summary, job params or bench configs.
3. **Shape.** Visible ASCII without spaces, at most 512 characters. It becomes an HTTP header value, so a space or a line break is refused at the contract.
4. **Delivery.** `config-update.llmPorts[]` gains an optional `apiKey` per port. This follows the HF-token rule: secrets ride `config-update`, never a job or bench frame.
5. **When a token is presented.** While its setup is starting or running. A stopping setup presents none. The hub re-sends the head's config whenever a setup on a port that has a token moves into or out of starting-or-running, and when a token is set, replaced or cleared or its setup changes port. Rows that predate the one-live-setup-per-port rule can share a port while running: the most recent start wins. *Revised 2026-11-29 (IRI-188, [ADR-0027](0027-port-ownership-follows-the-served-model.md)):* adoption now needs the engine's model, so a token-protected engine started by hand is reached by a **loan** instead. While the probe sees an engine on a port whose model it cannot read, no live setup there presents a token, and no stop is under way or settling on that port, the most recently created stopped or failed setup that declares that port and holds a token lends it. The loan holds while the engine answers. It ends when the model reads as one the lender does not declare (and is not offered to that engine again until it goes away or the token changes), when the setup adopts the engine, when the engine goes away, or when the lender is removed. A lent token also reaches benchmarks against that port. *Revised again 2026-11-29 (ADR-0028):* no token is lent to an engine the agent reports as started outside Irori; with provenance-capable agents the loan therefore applies only where provenance is `unknown`.
6. **Agent.** A probe is built with its port's token and replaced when the token changes. Benchmarks take the token of their target port from the same table. The agent holds tokens in memory only.
7. **Loopback only.** A token goes to the node's own engine. The hub attaches a token only to an assignment whose host is loopback; the agent keeps it only while the final probe target is loopback (so an environment override to another host drops it); a benchmark naming a non-loopback host gets none.
8. **Failure.** A token that cannot be decrypted (rotated hub key, damaged envelope) is skipped and logged without its envelope; the setup then behaves as if it had none until the operator re-enters it.

Out of scope: Irori does not check tokens presented by clients at the capture proxy, and it does not export the token to the start and stop scripts. The engine's own configuration remains the source of the token.

## Consequences

### Positive

- Token-protected engines turn healthy and can be benchmarked.
- The token has one storage place and one delivery path, both already used for secrets.
- No new job kind, frame type or agent-side file.

### Negative

- The operator enters the token twice: in the engine's configuration and in the setup.
- A duplicated setup does not inherit the token, because the browser never receives it.
- A hub database dump plus `ENCRYPTION_KEY` yields the tokens, as it already does for SSH credentials.

### Risks and mitigations

- **The token crosses the agent WebSocket.** It is as exposed as the HF token and the agent's own token. Agents behind a TLS proxy use `wss://`; on the plain LAN link the homelab trust model of ADR-0002 applies.
- **A token sent to the wrong engine.** The token goes to whatever answers the setup's port on its head node while the setup is starting or running. The hub cannot tell the setup's engine from another local service on that port: after a stop (once the 30 s stop grace has passed; the grace is hub memory, so after a hub restart there is none), any service that binds the port and answers like an engine, including with a 401, makes the hub adopt the setup as running and present the token again. This is accepted under the homelab trust model of ADR-0002: binding a serving port on a fleet node already requires access to that node. The loopback rule keeps the token on the node. Removing the token from the setup is the way to stop presenting it.
- **Usage rows.** A benchmark through the capture proxy records the sha256 of the presented token as the client key hash (IR-55), like any client's. The token itself is not stored.
- **Benchmark errors.** A failed benchmark stores the first 200 characters of the engine's error body. An engine that echoes the presented credential in an error would put it there.
- **An agent that predates the field** drops it. Its setups read as they do today, with no error.
- **Probes through the capture proxy.** The proxy forwards the header unchanged to the loopback engine; captured requests store only a hash of a presented token (IR-55).
- **Leak through logs.** The agent's change-detection key and log lines use `host:port` only. Tests assert the token is absent from setup reads and the stored row.

## Implementation and validation

Implemented in IR-302 (IRI-185): migration `0033_setup_api_key`, `engineApiKeySchema` in core, `engineApiKeys` in the setups service, `getEngineApiKeys` in the hub, `LlmProbeSet` in the agent, and the wizard field.

Evidence: unit tests for the contract, the encrypted row, the starting-or-running rule, the config-update frame, probe rebuild on change, and the loopback rule. Acceptance needs a token-protected engine on the fleet reaching `healthy` and completing a benchmark.

## Revisit triggers

- Irori needs to authenticate clients itself (a token checked at the capture proxy).
- Irori should generate the token and hand it to the engine through the start script.
- A second engine credential type appears (mTLS, a header other than `Authorization`).
- The agent link stops being trusted on the LAN.

## References

- IR-300 (epic), IR-302 / IRI-185, `tasks/research-serve-bearer-token-and-script-args.md`, `tasks/IRI-185-serve-bearer-token.md`
- ADR-0002 (secrets at rest), ADR-0008 (capture proxy), ADR-0015 (serve execution user)
- IRI-019 (HF token in config-update)
