# Research: setup port ownership follows the served model, and saving is never port-blocked

**Tracker target:** Jira `IR` (epic IR-303; IRI-186 = IR-304, IRI-187 = IR-305, IRI-188 = IR-306), mirrored as `IRI-<n>` task files.

## Summary

Two user-reported defects, one root cause each:

1. **Saving a setup is refused when its head port is "live".** The Review step of *New setup* (and Edit) fails with
   `port 8081 on DGX-1 is already served by setup "GLM-5.3-Flash-EXL3-TP4" — stop it first, or pick another port`.
   Two setups may legitimately share a port as long as only one serves at a time. The check belongs on **Start** only.
2. **A hand-started engine is credited to the wrong setup.** The operator started DeepSeek-V4.1-Flash-1017 by hand on DGX-1:8081.
   Irori shows the GLM setup as running ("wrong engine") and the running-engines list labels the DS4.1 engine with the GLM setup's name.
   The ownership rule for a port looks only at **who started last**, never at **which model answers**. On top of that, poll truth
   adopts *any* engine on the port as "running/foreign" for a setup whose own process is gone.

Defect 2 also feeds defect 1: the phantom "running" GLM row is the "live rival" that blocks the DS4.1 save.

## Current state (evidence)

### Save-time port guard
- `ensurePortFree` refuses when any sibling on (head, port) has a live status: `apps/server/src/setups-service.ts:579-591`.
- Called from `create` (`setups-service.ts:697`) and `patch` when the port changes (`setups-service.ts:734`).
- The same guard already exists at **start**: `setups-service.ts:795-803` (`liveRivalOnPort` → `SetupStartError`).
- Live statuses are `starting | running | stopping`: `setups-service.ts:135-136`.
- Test asserting the start guard: `apps/server/test/setups.test.ts:824`.

### How a stopped GLM row becomes "running" for someone else's engine
- The driver-truth poll is sent for **every** row on an online head, stopped rows included: `setups-service.ts:1093-1106` (`setup-status` every 3rd tick).
- Poll reply `stopped` with `exitCode === null` (process group gone) goes through the IR-151 probe-truth branch: `setups-service.ts:1025-1054`.
  If the probe sees *anything* on the port and there is no `portRival`, the row becomes `status = "running"`, and `health = "foreign"` when the model does not match (`:1045-1047`).
  So "my process is dead, but someone answers my port with a different model" reads as **running**.
- `evaluateHealth` does the same for rows already starting/running: `setups-service.ts:648-657` (foreign ⇒ `status = "running"`). Nothing ever demotes a foreign row while the port keeps answering.
- Tests codify the "foreign keeps running" behaviour: `apps/server/test/setups.test.ts:625-637` and `:708-714`.

### Ownership ignores the model
- `portRival` (hub): a never-started row owns nothing; otherwise the most recent `lastStartedAt` wins. The model is not considered: `setups-service.ts:536-556`.
  Consequence: a saved-but-never-started DS4.1 row can **never** adopt the DS4.1 engine (GLM has a `lastStartedAt`, so GLM is the rival), while GLM adopts it as foreign.
- `pickPortOwner` (web) applies the same rule to name the managed setup on each running engine: `apps/web/src/serve.ts:358-399`, `:572+`. This is where the DS4.1 engine gets the GLM label.
- `modelIdMatches` is a case-insensitive substring test: `packages/core/src/setups.ts:228-233`.

### Bearer token interaction (ADR-0026)
- Tokens are presented only for `starting | running` rows: `setups-service.ts:139`, `:1380-1395`.
- ADR-0026 §5 explicitly relies on adoption: "a token-protected engine started by hand is detected, its setup turns running, the token goes out, and the probe can then read the model" (`docs/adr/0026-per-setup-engine-bearer-token.md:53`).
- The probe counts a `401` on `/v1/models` as detected, with `model` left unread: `apps/agent/src/llm-probe.ts:469-476`.
- Today's side effect: the phantom-running GLM row hands **GLM's token** to the DS4.1 engine on every probe pass. That is a token going to an engine it was never meant for. Low severity on a single-operator LAN, but it contradicts the intent of ADR-0026.

## Gap analysis

| Want | Have |
|---|---|
| Save any number of setups on one port | Save refused while a sibling is live |
| One port serves one engine at a time | Enforced at start ✔ (keep) |
| A setup is "running" only when its model is the one answering | A setup is "running/foreign" whenever *anything* answers its port after its own process died |
| A hand-started engine is credited to the setup that declares its model | Credited to the setup started most recently |
| A setup's token goes only to that setup's engine | It goes to whatever answers the port while the row reads running |

## Proposed design

### A. Port check on Start only (IRI-186, small)
- Remove `ensurePortFree` from `create` and `patch`. Keep `ensurePortAssigned` (the probe still has to watch the port).
- Keep the start guard (`liveRivalOnPort`). Change its wording so it names the real problem: `port 8081 on DGX-1 is in use by setup "X" — stop it before starting this one`.
- Extend the start guard: refuse when the probe sees an engine on the port that no setup owns. Exception: if the engine already serves **this** setup's model, adopt it instead of launching a second process (that is story B's adoption, reached through Start).
- Wizard/Edit: turn the red Review error into a neutral note ("port 8081 is currently in use by GLM-… — you can save; starting will need the port free"). Save stays enabled.
- PATCH while the row itself is live is already guarded elsewhere (busy rows); leave that unchanged.

### B. Ownership by served model; no foreign adoption (IRI-187, the real bug)
1. **Owner of an answering port = the row whose model matches the probe's model.** When several rows match (duplicate setups of the same model), fall back to the most-recent-start rule. When none match, **no row owns the engine**. It shows as an unmanaged engine in the running-engines list, with no setup name. Apply the same function in hub (`portRival` → `portOwner(snap, rows)`) and web (`pickPortOwner`). Put it in `packages/core` so both use one rule.
2. **Foreign is never "running".**
   - Poll truth (`exitCode === null`): adopt to `running/healthy` only on a model match. A foreign answer gives `stopped`, with a note in `lastError` ("port 8081 is answering DeepSeek-V4.1-Flash-1017, which is not this setup's model").
   - `evaluateHealth` for a row that **is** starting/running and whose driver is alive: keep today's `foreign` health (the IR-221 "wrong engine" banner). Here the setup's own process is up and something else took the port, so it is worth surfacing.
   - Net rule: `foreign` is possible only while the row's own driver reports running. If the driver is gone and the model does not match, the row is `stopped`.
3. **Never-started rows can adopt.** Drop "a row that never started owns nothing" when the model matches. Saving DS4.1 and then having its engine already up turns the DS4.1 row running/healthy on the next poll. This is what the operator expected.
4. **Tokens follow ownership.** Because the GLM row no longer reads running, its token stops going to the DS4.1 engine.

### The token-protected hand-started engine (needs a decision)
With model-gated adoption there is a chicken-and-egg problem. The DS4.1 engine answers `401`, so the probe cannot read its model. No model means no match, the row is not adopted, and so its token is never presented.
Options:
- **(Recommended) Candidate token on 401.** When the port answers 401 and no row on it is starting/running, the hub hands the probe the token of the most plausible stopped row on that port: the only one with a token, or else the most recently saved. The probe reads the model, and ownership then follows the model. A token goes only to a port its setup declares. This **amends ADR-0026 §5** ("stopped setups never lend each other a token"), so it needs a new ADR under the amend rule (like ADR-0022 amending ADR-0018).
- *Rejected:* adopt on 401 without a model when exactly one row sits on the port. This brings back the identity-blind adoption the fix removes.
- *Rejected:* present every row's token in turn. It hands N tokens to an unknown engine.

### Rejected alternatives for the whole problem
- *Keep the save guard and just fix ownership:* the user explicitly wants alternative configs on one port; the guard's IR-155 rationale (two rows fighting for one port) is fully covered at start.
- *Demote foreign to "failed":* it misstates the setup. Nothing failed; it simply is not serving.

## Phased delivery plan

**Epic:** Setup port ownership follows the served model (IR).

| # | Story | Priority | Depends |
|---|---|---|---|
| IRI-186 | Saving a setup never checks the port; Start does | High | — |
| IRI-187 | Port ownership by served model; a foreign engine never makes a setup running; never-started rows adopt matching engines | Highest | — |
| IRI-188 | (if option chosen) Candidate token on 401 for hand-started protected engines + ADR amending ADR-0026 §5 | Medium | IRI-187 |

**IRI-186 acceptance**
- Creating or patching a setup onto a port held by a live sibling succeeds (201/200). Covered by tests in `setups.test.ts`; the existing guard tests move to `start`.
- Start still refuses with the rival named; the existing `:824` test still passes.
- Wizard Review shows an informational note, not an error, and Save works.

**IRI-187 acceptance**
- GLM row (started earlier, process gone) + probe shows `deepseek-v4.1-flash-1017` on 8081 ⇒ GLM row ends `stopped`, `health null`, `lastError` names the answering model. DS4.1 row (never started) ⇒ `running/healthy`.
- Running-engines list labels the engine "DeepSeek-4.1-Flash-1017", not GLM; the web and hub rules agree (one shared core function, unit-tested in `packages/core`).
- A live-driver row whose port is taken by another model still shows `foreign` / "wrong engine" (IR-221 kept).
- The IR-151 daemonized case still holds `running/healthy` on a model match.
- The GLM token stops going to port 8081 once GLM reads stopped. Covered by a `probeTokens` test.
- Rewrite the tests at `setups.test.ts:625-637` and `:708-714`, which today assert the old poll-truth foreign→running behaviour.

**Deploy:** hub, web and agent bundle (probe fix). No migration. Rollback is a plain revert.

## Risks and open questions
1. **Substring model matching** (`modelIdMatches`) could make two similar names both "match" (for example `GLM-5.3-Flash` vs `GLM-5.3-Flash-EXL3`). Proposed default: prefer an exact normalized match, then substring, then most-recent-start.
2. **401 engines (token case)**: pick option above (default: candidate token + ADR amendment, as a separate story).
3. **Proxy/usage attribution** (ADR-0008/0010) tags traffic by port → setup. [INFERENCE] It probably uses the same "running row on port" notion and would follow the fix automatically. Verify during implementation.
4. **Duplicate setups of the same model on one port** (for example the same model with different args): ownership falls back to most-recent-start. That is acceptable.

## Overlap findings
- Jira `IR` open issues matching port/foreign/adopt: **none**.
- Builds on IR-151 (poll-truth adoption), IR-155 (one live setup per port), IR-221 (foreign banner), IRI-185/ADR-0026 (tokens). None of these is reopened; the changes amend their behaviour as described.
