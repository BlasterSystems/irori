# ADR-0028: Engine provenance comes from the agent; external engines are adopted explicitly

- **Status:** Proposed
- **Date:** 2026-11-29
- **Decision owners:** Owner (implementation gate pending, IR-307)
- **Scope:** Agent LLM probe snapshots, setup driver records, hub port ownership and Start/Adopt, Serve UI
- **Tags:** serving, setups, probe, agent, provenance, security
- **Supersedes:** None
- **Related:** Refines [ADR-0027](0027-port-ownership-follows-the-served-model.md) decision 1 (still Proposed): provenance is consulted before model ids when the agent reports it.
- **Superseded by:** None

## Context

ADR-0027 made the engine on a port belong to the setup that declares its model. Model ids cannot answer the operator's question, "did Irori start this?":
- a hand restart of the same model looks exactly like Irori's own engine;
- a token-protected engine hides its model behind a 401.

The agent runs as root (ADR-0003). Every engine Irori starts runs in a per-setup scope unit (ADR-0017), or, for daemonized and Docker recipes, comes up on the setup's port right after Irori's start.

## Decision drivers

- Report fact, not inference, about who launched an engine.
- Never adopt silently an engine Irori did not start.
- Read a token-protected engine's model without sending it a token.
- Never move command lines or environments, which can hold secrets, off the node.

## Considered options

### Option 1: agent-asserted provenance per probed port (chosen)

Described under Decision.

### Option 2: keep inferring from model ids (ADR-0027 only)

It cannot tell a hand restart from Irori's own engine. Rejected.

### Option 3: ship the listener's full command line to the hub

It leaks `--api-key` and other secrets. Rejected.

### Option 4: provenance by process group alone

It misses daemonized and Docker engines (IR-151). Rejected.

## Decision

1. **Listener identity.** For each probed loopback port the agent finds the LISTEN socket inode in `/proc/net/tcp{,6}`. When that inode changes, it resolves the owning pid, the pid's start time, and its cgroup (scope unit, Docker container id). The result goes on the snapshot as `listener`.
2. **Origin.** The agent reports `origin` and `originSetupId`:
   - `irori` when the listener is in a setup's scope unit, is the agent's own capture proxy for a setup, or is the exact process (pid and start time) recorded when that setup's start first answered on its port;
   - `external` otherwise;
   - `unknown` when the listener cannot be resolved, and from older agents.

   The hub now sends the setup's port on `setup-start` (`servePort`). Recorded listeners persist in the driver state and survive agent restarts while the process lives.
3. **Model from the command line.** When the engine's API gives no model, the agent reads the listener's argv locally and keeps only the model value (`--served-model-name`, `--alias`, `--model-path`, `--model`, `-m`, or `vllm serve <model>`).
4. **Ownership.** The hub and web consult provenance first. `irori` names the owner, whatever the model ids say. An `external` engine belongs to no setup. `unknown` falls back to ADR-0027.
5. **Adopt.** A setup whose model an external engine serves offers **Adopt** (`POST /api/v1/setups/:id/adopt`):
   - the hub sends `setup-adopt` with the listener it saw;
   - the agent re-checks that exact process holds the port, then writes a driver record with the setup's scripts and that listener (nothing is spawned);
   - from then on the engine reads `irori` for that setup, and Stop runs the setup's stop script. The confirmation says so.

   Start refuses a port held by an external engine and points at Adopt. Adopt needs the agent's `provenance` hello capability.

## Consequences

### Positive

- The UI says whether Irori started an engine, and a hand restart is no longer mistaken for Irori's engine.
- A token-protected engine's model is read without sending a token, so the IRI-188 loan rarely applies.
- Irori's own Docker and daemonized engines keep their provenance across agent restarts, which they lost before.

### Negative

- Hand-started engines are no longer taken over automatically (IR-151 and IRI-187 did that); the operator presses Adopt once.
- The cmdline path does not see engines published with Docker `-p` (the listener is `docker-proxy`). Their model still needs the API or a token.
- When a model is read from the command line, the token loan does not trigger. A 401 engine's metrics then stay unread until it is adopted and its setup's own token goes out.

### Risks and mitigations

- **Pid reuse:** identity is pid plus start time.
- **fd-scan cost:** the scan runs only when a port's socket inode changes.
- **Secret leakage:** only a normalized model id leaves the argv reader. Agent tests assert that `--api-key` values never reach the snapshot.
- **Rollback:** the agent fields are optional on the wire (older hubs drop them, older agents read `unknown`). No migration.

## Implementation and validation

- `apps/agent/test/provenance.test.ts`: procfs parsing, the resolver cache, the origin rules, command-line model extraction, and secrets never shipped.
- `apps/agent/test/setups.test.ts`: `servePort` and the recorded listener survive a restart; adoption.
- `apps/server/test/setups.test.ts` ("engine provenance"): launcher before model, no silent adoption, Adopt and its refusals, `servePort` on start.
- `apps/web/test/serve.test.ts`: the external tag, Adopt into the declaring setup, legacy fallback.

## Revisit triggers

- Engines run in other network or pid namespaces (the listener becomes unresolvable).
- A container runtime API becomes available on the nodes, which would cover `-p` engines.

## References

- [ADR-0003](0003-privileged-agent-outbound-ws.md), [ADR-0017](0017-serving-survives-agent-death.md), [ADR-0026](0026-per-setup-engine-bearer-token.md), [ADR-0027](0027-port-ownership-follows-the-served-model.md)
- Design: `tasks/research-engine-provenance.md`; epic IR-307
