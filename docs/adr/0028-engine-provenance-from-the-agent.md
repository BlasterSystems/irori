# ADR-0028: Engine provenance comes from the agent; external engines are adopted explicitly

- **Status:** Proposed
- **Date:** 2026-11-29
- **Decision owners:** Owner (implementation gate pending, IR-307)
- **Scope:** Agent LLM probe snapshots, setup driver records, hub port ownership and Start/Adopt, Serve UI
- **Tags:** serving, setups, probe, agent, provenance, security
- **Supersedes:** None
- **Related:** Revises, in place, [ADR-0027](0027-port-ownership-follows-the-served-model.md) decisions 1 (ownership), 3 (Start adopts by model) and 4 (token loan), and [ADR-0026](0026-per-setup-engine-bearer-token.md) §5 (no loan to external engines). Both are still Proposed, so they are edited with dated notes rather than amended.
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

1. **Listener identity.** For each probed loopback port the agent finds the LISTEN socket inode in `/proc/net/tcp{,6}`. A socket bound to loopback or the wildcard (what the probe reaches) wins over another bind address. When that inode changes, it resolves the owning pid, the pid's start time, and its cgroup (scope unit, Docker container id). The result goes on the snapshot as `listener`. An inode whose owner cannot be found is retried only every 30 s.
2. **Origin.** The agent reports `origin` and `originSetupId`:
   - `irori` when the listener is in a setup's scope unit, is the agent's own capture proxy for a setup, is the exact process (pid and start time) recorded for the setup, or runs in the same Docker container as that recorded process. A record is made when the setup's port first answers, and only for an engine that **started** during that start: after it began and, for a daemonizing script, no later than 10 s after the script exited. For a containerised listener, either the listening process or the container's first process may fall in that window. So an entrypoint that prepares weights for minutes before the server binds (`docker run -d`) counts, and so does a server started with `docker exec -d` into a container that was already running. Times are compared in boot clock ticks (the start is stamped from `/proc/uptime`, the process from `/proc/<pid>/stat`), so wall-clock steps cannot skew them. The time the engine takes to load does not matter. Engines behind Irori's capture proxy record the engine on the loopback engine port;
   - `external` otherwise;
   - `unknown` when the listener cannot be resolved, and from older agents.

   The hub now sends the setup's port on `setup-start` (`servePort`). Recorded listeners persist in the driver state. A record whose process group is gone but whose recorded process (same pid and start time) still runs is restored at agent start, with its stop script.
3. **Model from the command line.** When the engine's API gives no model, the agent reads the listener's argv locally and keeps only the model value (`--served-model-name`, `--alias`, `--model-path`, `--model`, `-m`, or `vllm serve <model>`).
4. **Ownership.** The hub and web consult provenance first. `irori` names the owner whatever the model ids say, and names no one when that setup is no longer on the port. An `external` engine belongs to no setup and is never lent a stopped setup's token. `unknown` falls back to ADR-0027.
5. **Adopt.** A setup whose model an external engine serves offers **Adopt** (`POST /api/v1/setups/:id/adopt`):
   - the hub sends `setup-adopt` with the listener it saw;
   - the agent re-checks that exact process holds the port, then writes a driver record with the setup's scripts and that listener (nothing is spawned);
   - from then on the engine reads `irori` for that setup, and Stop runs the setup's stop script. The confirmation says so.

   Start refuses a port held by an external engine and points at Adopt. Adopt needs the agent's `provenance` hello capability and is refused for usage-capture setups, whose proxy must bind before the engine. One agent request per setup at a time: Start and Adopt refuse while either waits for an ack. A probe pass received before the adoption cannot undo it.
6. **Rollout.** Engines launched by an older agent outside a scope (daemonized, Docker) read `external` once their node runs the new agent. The agent marks a listener `predatesAgent` when the listening process itself (never its container) started before the running agent did. This holds after any agent restart, not only an upgrade. It is safe because a row can only be healthy on an external engine through the rollout itself: every other path marks a row healthy only for an engine it owns. A row that is running and healthy on its own model, on such an engine, is adopted automatically, and logged. This happens at most once per row and engine: a failed attempt is not retried, and the row then follows the normal rules. An engine started after the upgrade, such as a hand restart however fast, is never adopted automatically.

## Consequences

### Positive

- The UI says whether Irori started an engine, and a hand restart is no longer mistaken for Irori's engine.
- A token-protected engine's model is read without sending a token, so the IRI-188 loan rarely applies.
- Irori's own Docker and daemonized engines keep their provenance across agent restarts, which they lost before.

### Negative

- Hand-started engines are no longer taken over automatically (IR-151 and IRI-187 did that); the operator presses Adopt once.
- The cmdline path does not see engines published with Docker `-p` (the listener is `docker-proxy`). Their model still needs the API or a token.
- When a model is read from the command line, the token loan does not trigger, and an external engine is never lent a token. A 401 engine's metrics then stay unread until it is adopted and its setup's own token goes out.
- Adopting sends the setup's bearer token to the adopted process (its model id is self-reported). The Adopt confirmation says so.
- An Irori engine whose recipe restarts it outside the scope (a supervisor, a systemd `Restart=` unit, or a Docker `-p` recipe, whose listener is the recreated `docker-proxy`) reads `external` after the restart and needs Adopt. A host-network container restarted in place stays Irori's, including a `docker restart` by hand; that is a restart of Irori's engine, not a new one.

### Risks and mitigations

- **Pid reuse:** identity is pid plus start time.
- **fd-scan cost:** the scan runs only when a port's socket inode changes.
- **Secret leakage:** only a normalized model id leaves the argv reader. Agent tests assert that `--api-key` values never reach the snapshot.
- **Rollback:** the agent fields are optional on the wire (older hubs drop them, older agents read `unknown`). No migration. Rolling the agent back loses provenance (back to ADR-0027); rolling the hub back leaves `setup-adopt` records, which older hubs never send, harmless on the agent.
- **Rollout:** see decision 6. A daemonized engine that is unhealthy at that moment needs a manual Adopt.

## Implementation and validation

- `apps/agent/test/provenance.test.ts`: procfs parsing, the resolver cache, the origin rules, command-line model extraction, and secrets never shipped.
- `apps/agent/test/setups.test.ts`: `servePort` and the recorded listener survive a restart; adoption.
- `apps/server/test/setups.test.ts` ("engine provenance"): launcher before model, no silent adoption, Adopt and its refusals, `servePort` on start.
- `apps/web/test/serve.test.ts`: the external tag, Adopt into the declaring setup, legacy fallback.
- IR-339 (2026-12-02): §4 now governs setup *status* too, not only ownership. An engine the agent names as launched for a setup keeps it running and healthy at every gate (start-script exit, driver-truth poll, health tick, Start's adopt) whatever the model ids say; a mismatched id becomes the note `serving <id>; this setup declares <id>`. The Overview hero covers such a port under its setup. Tests: `apps/server/test/setups.test.ts` ("…whatever the model ids say (IR-339)"), `apps/web/test/overview-setup-coverage-ir339.test.ts`.

## Revisit triggers

- Engines run in other network or pid namespaces (the listener becomes unresolvable).
- A container runtime API becomes available on the nodes, which would cover `-p` engines.

## References

- [ADR-0003](0003-privileged-agent-outbound-ws.md), [ADR-0017](0017-serving-survives-agent-death.md), [ADR-0026](0026-per-setup-engine-bearer-token.md), [ADR-0027](0027-port-ownership-follows-the-served-model.md)
- Design: `tasks/research-engine-provenance.md`; epic IR-307
