# ADR-0027: Port ownership follows the served model; a token may be lent to an unreadable engine

- **Status:** Proposed
- **Date:** 2026-11-29
- **Decision owners:** Owner (implementation gate pending, IR-303)
- **Scope:** Serving setups: status from probe truth, port ownership (hub and web), save/start port rules, bearer-token delivery to the probe
- **Tags:** serving, setups, probe, security, secrets, agent
- **Supersedes:** None
- **Related:** [ADR-0026](0026-per-setup-engine-bearer-token.md) §5 is revised in place for the token loan. ADR-0026 is still Proposed, so it is edited, not amended. Decisions 1, 3 and 4 are revised in place by [ADR-0028](0028-engine-provenance-from-the-agent.md).
- **Superseded by:** None

## Context

Several setups can describe one head port: alternative configurations of the same recipe, or different models that take turns. The probe reports whether an engine answers a port and, when it can read it, which model that engine serves.

Until now the hub assigned the answering engine to the setup **started most recently** (IR-155, IR-191), whatever model the engine served. Poll truth (IR-151) then turned that setup `running` with health `foreign` whenever anything answered, even after its own process had died. On the fleet an operator stopped GLM, started DeepSeek V4.1 on port 8081 by hand, and saw:

- the GLM setup reading as running ("wrong engine");
- the running-engines list labelling the DeepSeek engine with GLM's name;
- GLM's bearer token being sent to the DeepSeek engine;
- the DeepSeek setup refused at save time, because GLM looked live on the port.

ADR-0026 §5 says a token goes out only while its setup is starting or running, and that a hand-started token-protected engine gets its token because its setup is adopted first. Once adoption requires a model match (below), that order no longer works: an engine behind a token answers 401, so its model cannot be read, and an unread model cannot be matched.

## Decision drivers

- A setup must never read as running on an engine that is not its own.
- A hand-started engine is credited to the setup that describes it. *(Revised by ADR-0028: when the agent reports provenance, credited only by an explicit Adopt.)*
- Saving a configuration is not serving it.
- A token goes only to a port its own setup declares, and only when it is needed.

## Considered options

### Option 1: ownership by model, with a narrow token loan (chosen)

Described under Decision.

### Option 2: keep start-order ownership and only fix the labels

This is cheaper, but the GLM row still reads running and the save is still refused. It does not fix the actual fault.

### Option 3: when the model cannot be read, try every token declared for the port in turn

This would find the right token, but it hands every token on the port to an unknown engine. Rejected.

### Option 4: adopt on 401 when exactly one setup declares the port

This brings back adoption that ignores which engine is answering, the fault this ADR removes. Rejected.

## Decision

1. **Ownership.** The engine answering (head, port) belongs to a setup that declares its model, using one "declares" predicate, `modelIdMatches`: one id contains the other, or both name the same model once an `org/` or path prefix is dropped. Among the declaring setups:
   - a live one (starting, running or stopping) wins over one that is not, so an engine Irori launched is never handed to a parked sibling;
   - then an exact id beats a containment match;
   - then the most recent start wins, with a live row winning a tie;
   - a setup that never started is still eligible.

   If the model is known and no setup declares it, the engine belongs to none and is listed as unmanaged. If the model cannot be read, the IR-155 rule stands. Hub and web share `pickPortEngineOwner` in `@irori/core`. Adopting an engine (by poll or at Start) records `lastStartedAt`, so the adopted row also wins ties later.

   *Revised 2026-11-29 ([ADR-0028](0028-engine-provenance-from-the-agent.md)):* when the agent reports provenance it decides first. An engine Irori launched belongs to that setup, or to no one if that setup is gone from the port. An engine started outside Irori belongs to no setup until one adopts it explicitly. The model rule below applies only to agents that report `unknown`, so "a setup that never started is still eligible" now covers only those agents.

2. **Status.** Only driver truth stops a setup.
   - The health watcher never writes `stopped`. When a sibling owns the engine, or an undeclared engine answers, it sets `foreign` ("wrong engine") with a note.
   - When the driver-truth poll finds the setup's process gone, the setup is `running` only if its own model answers. If another model answers, it is `stopped`, with a note naming that model.
   - A setup that was already running keeps an engine whose model cannot be read (for example a daemonized recipe whose engine answers 401 for a moment), as `running` with health `foreign`. So `foreign` means: this setup's driver may be live but its model is not seen, or its engine cannot be identified.
3. **Saving and starting.** Create and patch never check the port. Start refuses a port that a live sibling serves, or that an engine no setup accounts for answers. If the answering engine already serves this setup's model, Start adopts it instead of launching a second process. Start uses the probe's engine check only when the last pass arrived within 15 s, and never while a stop on that port is under way or settling; otherwise it launches as before.

   *Revised 2026-11-29 (ADR-0028):* with provenance, Start adopts only an engine the agent says Irori launched for this setup. An engine started outside Irori is refused, with a pointer to **Adopt**.

4. **Token loan.** ADR-0026 §5 is revised in place; that section is the authoritative text. In short: a stopped or failed setup's token may be lent to an engine on that setup's own port while the engine's model cannot be read. The loan ends as soon as the model reads as one the lender does not declare. It never happens while a stop is under way or settling on that port. A lent token also reaches benchmarks against that port, since the agent keeps one token per port.

   *Revised 2026-11-29 (ADR-0028):* no token is lent to an engine the agent reports as started outside Irori. The loan remains for agents that report `unknown`.

## Consequences

### Positive

- Status and labels say which engine actually serves.
- A hand-started engine is adopted by its setup, with or without a token. *(Revised by ADR-0028: on provenance-capable agents, only by an explicit Adopt.)*
- Alternative configurations of one port can be saved freely.
- A setup's token no longer goes to someone else's engine because that setup "owned" the port.

### Negative

- Two setups with near-identical model ids fall back to start order.
- A stopped setup's token can be sent to an engine on its declared port that turns out not to be its own. This happens only while that engine's model is unreadable. The exposure is the operator's own secret to the operator's own process on a port that secret was configured for.
- A live tokenless setup whose port answers 401 through someone else's token cannot be resolved automatically. The operator stops it.

### Neutral

- No schema change. The agent changes only in that its probe clears a stale model id (shipped as a normal agent bundle update). The loan state, including refused loans, is in hub memory and is rebuilt on the first tick after a restart.

### Risks and mitigations

- **Stale model from the agent.** The probe kept a model id across engines, so a new engine was reported under the old one's name. The agent now clears the model at every detection and when an engine goes away. This is covered by an agent test, and the dev deploy ships it.
- **Probe lag after a model swap.** A just-stopped engine can show in up to three passes. The health watcher never stops a row; lending and Start's engine check skip stopping and settling ports.
- **Rollback.** Reverting is safe: there is no schema change, and the loan state is in hub memory. A node still on an older agent keeps reporting a stale model. That restores the original fault for that node: the previous setup can read running on a new token-protected engine. Update the agent bundle on every head along with the hub.

## Implementation and validation

- `apps/server/test/setups.test.ts` covers: the hand-started DeepSeek scenario; adoption at Start and the stale-snapshot launch; saving on a busy port; the loan limits (stop grace, foreign model, engine gone); and adoption of a token-protected engine.
- `packages/core/test/setups.test.ts` covers the owner rule, including live-first and path prefixes.
- `apps/agent/test/llm-probe.test.ts` covers the model being cleared between engines.
- `apps/web/test/serve.test.ts` covers attribution in the running-engines list.

## Revisit triggers

- The probe gains a reliable signal for "authorization required" separate from "model unread".
- Setups gain an explicit "adopt" action, or engines report an instance identity beyond the model id.

## References

- [ADR-0026](0026-per-setup-engine-bearer-token.md): bearer tokens; §5 amended here.
- IR-151, IR-155, IR-191, IR-221: poll truth, one live setup per port, the stopped-owner grace, and the wrong-engine banner.
