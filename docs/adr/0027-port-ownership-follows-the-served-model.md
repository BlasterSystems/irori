# ADR-0027: Port ownership follows the served model; a token may be lent to an unreadable engine

- **Status:** Proposed
- **Date:** 2026-11-29
- **Decision owners:** Not assigned
- **Scope:** Serving setups: status from probe truth, port ownership (hub and web), save/start port rules, bearer-token delivery to the probe
- **Tags:** serving, setups, probe, security, secrets, agent
- **Supersedes:** None
- **Amends:** [ADR-0026](0026-per-setup-engine-bearer-token.md) §5 ("When a token is presented"), for the hand-started-engine case only.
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
- A hand-started engine is credited to the setup that describes it.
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

1. **Ownership.** The engine answering (head, port) belongs to the setup that declares its model. An exact match (case-insensitive, `org/` prefix ignored) beats a substring match. Among equals, the most recent start wins, and a setup that never started is still eligible. If the model is known and no setup declares it, the engine belongs to none and is listed as unmanaged. If the model cannot be read, the IR-155 rule stands. Hub and web share one function, `pickPortEngineOwner` in `@irori/core`.
2. **Status.** A setup whose own process is gone (driver-truth poll) is `running` only when its model answers. Another model answering makes it `stopped`, with a note naming what answers. `foreign` ("wrong engine") stays only while the setup's own driver is live. A setup that was already running keeps an engine whose model cannot be read.
3. **Saving and starting.** Create and patch never check the port. Start refuses a port that a live sibling serves, or that an unaccounted engine answers. When the answering engine already serves the setup's own model, Start adopts it instead of launching a second process.
4. **Token loan (amends ADR-0026 §5).** On each tick the hub may lend the token of a stopped or failed setup to the probe of **that setup's own port**. All of these must hold:
   - no live setup on the port presents a token, and any live one is not healthy;
   - the probe sees an engine there whose model it cannot read.

   The lender is the newest such setup. Once made, the loan stays while the engine answers, even after its model becomes readable, so it does not flap. It ends when the setup adopts the engine and presents its own token, when the engine goes away, or when the lender is removed. Every change re-sends the head's config. All other parts of ADR-0026 are unchanged: encryption at rest, write-only API, per-port delivery, the token sent only to the node's own engine, and no token for a setup that is stopping.

## Consequences

### Positive

- Status and labels say which engine actually serves.
- A hand-started engine is adopted by its setup, with or without a token.
- Alternative configurations of one port can be saved freely.
- A setup's token no longer goes to someone else's engine because that setup "owned" the port.

### Negative

- Two setups with near-identical model ids fall back to start order.
- A stopped setup's token can be sent to an engine on its declared port that turns out not to be its own. This happens only while that engine's model is unreadable. The exposure is the operator's own secret to the operator's own process on a port that secret was configured for.
- A live tokenless setup whose port answers 401 through someone else's token cannot be resolved automatically. The operator stops it.

### Neutral

- No schema or agent change. The loan state is in hub memory and is rebuilt on the first tick after a restart.

## Validation

- `apps/server/test/setups.test.ts`: the hand-started DeepSeek scenario, adoption at Start, saving on a busy port, the lending limits, and adoption of a token-protected engine.
- `packages/core/test/setups.test.ts`: the owner rule.
- `apps/web/test/serve.test.ts`: attribution in the running-engines list.

## Related decisions

- [ADR-0026](0026-per-setup-engine-bearer-token.md): bearer tokens; §5 amended here.
- IR-151, IR-155, IR-191, IR-221: poll truth, one live setup per port, the stopped-owner grace, and the wrong-engine banner.
