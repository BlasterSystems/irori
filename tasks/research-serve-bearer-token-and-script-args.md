# Research: serve bearer token and start/stop command arguments

## Tracker target

Jira project `IR` (through the project `mcp-atlassian` server), local task ids `IRI-<number>`.
Resolved from `AGENTS.md` (task convention), `docs/DEVELOPMENT_PROCESS.md` §9 and recent commit subjects (`IR-299 / IRI-183`). Next free local id: `IRI-184`.

Tickets (created 2026-11-29 after owner approval): epic [IR-300](https://blastersystems.atlassian.net/browse/IR-300); IRI-184 = [IR-301](https://blastersystems.atlassian.net/browse/IR-301); IRI-185 = [IR-302](https://blastersystems.atlassian.net/browse/IR-302). The owner approved without answering the three open questions, so the proposed defaults stand until changed.

## Summary

Two independent gaps block serving a recipe such as `pico-dgx-ds4/ds41f-4xgx10-switchless`, whose engine is driven by one script with a subcommand (`engine/server/service.sh start`) and whose API expects a bearer token.

1. **Command arguments.** A setup stores one path per script and the agent executes that path with no arguments. A start command with a parameter cannot be saved, validated or run.
2. **Bearer token.** Irori's own calls to an engine (the probe and the benchmarks) can already send `Authorization: Bearer`, but nothing ever supplies a token: there is no field on the setup, in the database, or on any hub-to-agent frame.

Proposal: two stories under one epic. Both add a column and an agent-frame field, so both need a migration and an agent bundle update.

## Current state (evidence)

### Start and stop scripts

- The setup row holds two text columns, `script_start` and `script_stop` (`packages/db/src/schema.ts:348-349`).
- The create and patch contracts take them as plain strings, 1 to 1024 chars (`packages/core/src/setups.ts:81-82`, `:95-96`).
- The hub sends them unchanged in the `setup-start` frame (`apps/server/src/setups-service.ts:740-743`; frame schema `packages/core/src/job-messages.ts:53-75`).
- The agent refuses to start unless the whole string passes `test -x` (`apps/agent/src/setups.ts:518-526`; `isExecutable` at `:193-200`).
- The spawn argv is the script alone: `serveSpawnArgv` returns `[script]`, or the runuser wrap around `[script]` (`apps/agent/src/setups.ts:275-282`). Start uses it at `:576`, stop at `:918`.
- No working directory is set on either spawn (`apps/agent/src/setups.ts:597-601`, `:923-927`), so scripts inherit the agent's.
- Stop reads the script from the persisted run record, not from a new frame (`apps/agent/src/setups.ts:725-728`, `:918`; record shape `:146-150`). The `setup-stop` frame carries no script (`packages/core/src/job-messages.ts:77-82`).
- Create-time validation is `test -x` per path on the head (`apps/agent/src/setups.ts:472-479`; frame `packages/core/src/job-messages.ts:122-127`).
- The wizard composes each path from a recipe folder and a script name. A name containing `/` is used verbatim and the folder is ignored (`apps/web/src/serve.ts:587-594`). A path that does not start with `/` is then rejected (`apps/web/src/serve.ts:321-326`).

Result for `engine/server/service.sh start`: the name contains `/`, so the folder is dropped; the relative path fails the absolute-path rule; and even as an absolute path, the trailing ` start` would fail `test -x` and would never reach the script as an argument.

### Bearer token

- The agent probe accepts an optional `apiKey` and sends it as a bearer header (`apps/agent/src/llm-probe.ts:30-31`, `:333`). The agent builds every probe without one (`apps/agent/src/main.ts:65`).
- The probe config the hub pushes is `{port, host}` only (`packages/core/src/agent-messages.ts:72-79`; built in `apps/server/src/hub.ts:207-216`).
- The benchmark runner accepts `apiKey` (`apps/agent/src/bench/runner.ts:20-25`, `:56`) and the stream helpers send it (`apps/agent/src/bench/stream.ts:160-161`, `:265-266`). The `bench-run` frame has no such field (`packages/core/src/bench.ts:250-255`) and the agent starts benches without it (`apps/agent/src/main.ts:430`).
- The setup contracts and table have no token field (`packages/core/src/setups.ts:74-101`, `packages/db/src/schema.ts:335-362`).
- An engine behind an auth wall is still detected: `/v1/models` answering 401 counts as OpenAI-compatible, but no model id is read (`apps/agent/src/llm-probe.ts:467-474`). The hub marks a setup healthy only when the probed model matches; otherwise it reads `foreign` (`apps/server/src/setups-service.ts:577-582`). So a token-protected engine never turns healthy today.
- The capture proxy drops only hop-by-hop headers (`packages/proxy/src/proxy.ts:18-29`), so a client's own `Authorization` header reaches the engine. `[INFERENCE]` from the header list; the forwarding loop was not traced line by line.
- No browser or hub code calls an engine's API directly; the only callers found are the agent probe and the agent benchmarks (`apps/web/src/*.ts` fetches all target the hub's `/api/`).
- Precedents for secrets: AES-256-GCM helpers (`packages/db/src/crypto.ts:18`, `:28`, ADR-0002); the HF token rides `config-update` and never job params (`packages/core/src/agent-messages.ts:89-94`, `apps/server/src/hub.ts:217-220`); audit redaction already covers `apikey`, `bearertoken` and `authorization` keys (`packages/core/src/audit.ts:86-102`).

## Gap analysis

| Need | Today | Gap |
|---|---|---|
| Run `service.sh start` / `service.sh stop` | Path only, no argv | Arguments in the contract, the frame, the run record and the spawn |
| Enter `engine/server/service.sh` under a recipe folder | Sub-path names ignore the folder, then fail the absolute rule | Join relative names with the folder |
| Irori reads a token-protected engine | Probe and bench can send a token; none is stored or delivered | Storage, delivery to the agent, wizard field |
| Operator sees whether a token is set | Nothing | Write-only field plus a "set" indicator |

## Proposed design

### A. Command arguments

Decision: keep the script path as it is and add an ordered argument list beside it.

- **Data:** `script_start_args` and `script_stop_args`, `jsonb` string arrays, default `[]`. Existing rows need no backfill.
- **Contract:** `scriptStartArgs` / `scriptStopArgs` on create, patch, info and the `setup-start` frame. Limits: at most 16 arguments, 256 chars each, no NUL or newline.
- **Agent:** `serveSpawnArgv(script, args, wrap, path)` appends the list after the script, inside the runuser wrap. No shell is involved, so an argument is never interpreted. `test -x` keeps checking the path alone. The run record stores both lists; stop uses the record's list, and a record written before this change counts as `[]`.
- **Wizard:** the two fields become "Start command" and "Stop command". The web client splits the text into path and arguments (whitespace, with single and double quotes), shows the split on the review step, and sends the structured form. A relative name with `/` is joined to the recipe folder instead of being used verbatim; absolute and `~` names keep today's behaviour.
- **Old agents:** an agent that predates this change would drop the unknown field and run `service.sh` with no subcommand. The hub therefore refuses to start a setup with arguments on an agent below the first version that supports them, with a message that names the update. Same mechanism as `AGENT_UPDATE_MIN_VERSION` (`packages/core/src/version.ts:9`).
- **Audit:** add both lists to `summarizeSetup` (`apps/server/src/app.ts:122-138`).

Rejected:

- **One command-line string run through `sh -c`.** Brings quoting and injection questions into a root agent and breaks the `test -x` check and the ADR-0015 runuser shape.
- **Tell users to write wrapper scripts.** Works today, but it is the workaround this request is asking to remove.
- **Parse the command line on the agent.** The structured list is easier to validate, audit and show than a string each side must parse the same way.

### B. Bearer token

Decision: a per-setup, write-only token that Irori presents on its own calls to that setup's port.

- **Data:** `setups.api_key`, nullable text holding the AES-256-GCM envelope (ADR-0002 key, `encryptSecret`).
- **Contract:** create and patch accept `apiKey: string | null` (null clears, absent keeps). `SetupInfo` exposes only `apiKeySet: boolean`. The token is never returned by any read.
- **Delivery:** the hub adds the token to the head node's probe assignment in `config-update` (`llmPorts[].apiKey`), following the HF-token precedent. The agent passes it to `LlmPortProbe`, and rebuilds the probe when the token changes (the change check compares only `host:port` today, `apps/agent/src/transport.ts:631-633`).
- **Benchmarks:** the agent looks the token up by target port from its probe config and hands it to `BenchRunner`. The token stays out of the `bench-run` frame and out of the stored bench config.
- **Wizard:** a masked "API bearer token (optional)" field on the scripts step, a "set / not set" line on the review step and on the setup detail, and "Replace" / "Clear" when editing.
- **Not in scope:** the capture proxy keeps passing client headers through; Irori does not check client tokens.

Rejected:

- **Reuse the env exports.** They are plain, readable through the API and written to the audit summary.
- **One global token.** Each recipe sets its own.
- **Send the token in `bench-run`.** Job and bench params are stored and shown; the HF-token rule keeps secrets off them.

### ADR

Story B introduces a new secret class that is stored on the hub and pushed to nodes. It follows ADR-0002 and the HF-token precedent closely, but it is security-sensitive and durable, so a short ADR (next id `0026`) is recommended. Story A is a contract extension and needs none.

## Phased delivery plan

Epic (IR-300): **Serve setups: command arguments and bearer token**

### Story 1 (IR-301 / IRI-184): start and stop commands accept arguments. Priority: high

It goes first because the recipe cannot be started at all without it.

Acceptance criteria:

- A setup with start `…/engine/server/service.sh` + `["start"]` and stop `…/engine/server/service.sh` + `["stop"]` saves, validates on the head, starts and stops.
- Typing `engine/server/service.sh start` with a recipe folder set composes to the absolute path plus one argument, shown on the review step.
- An argument containing spaces survives when quoted; no argument is ever shell-expanded (test with `$(id)` and `;`).
- A run started before an agent restart still stops with its recorded arguments.
- Starting a setup with arguments on an agent below the minimum version is refused with a clear message; setups without arguments behave as before on every agent.
- Existing setups and curated recipe installs are unchanged.
- Tests: core schema limits, agent argv (wrapped and unwrapped), stop from record, hub version gate, web tokenizer and path composition. Docs: `docs/API.md`, `docs/SPEC.md` §7.

### Story 2 (IR-302 / IRI-185): per-setup bearer token for Irori's engine calls. Priority: high

Acceptance criteria:

- The wizard accepts an optional token; it is stored encrypted and never returned by the API, the SSE stream, logs or the audit trail.
- With the token set, a token-protected engine's setup reaches `healthy` and shows its model.
- Benchmarks against that port succeed.
- Changing or clearing the token takes effect on the next probe without an agent restart.
- An agent that predates the change keeps working; the setup reads as today (`foreign`).
- ADR-0026 proposed and indexed. Docs: `docs/API.md`, `docs/CONFIGURATION.md`, `docs/SECURITY_AUDIT.md`.

Both stories are deploy-affecting: one migration each and a new agent bundle on every head.

## Risks and open questions

1. **What "bearer token on the api calls" covers.** This document assumes Irori must *present* a token to an engine that requires one. The other reading is that Irori should *require* a token from clients at the capture proxy. Proposed default: present only.
2. **How the engine learns its token.** Either the recipe's own config holds it and Irori just needs a copy, or Irori should export it to the start script (for example as `API_KEY`). Exporting puts the token in the agent's run-state file on the node (`apps/agent/src/setups.ts:1077-1085`, the record's `env`). Proposed default: do not export in this story.
3. **Working directory.** The example was typed from the recipe folder. The agent sets no `cwd`. If `service.sh` depends on it, arguments alone will not be enough. Proposed default: no `cwd` change; confirm by running the script from another directory on dgx-1. If it does depend on it, add "run in the recipe folder" to Story 1.
4. **Token on the node.** The agent holds the token in memory only (config-update is re-sent on reconnect). `[INFERENCE]` that the agent does not persist `config-update`; to be verified in implementation.
5. **Edit round trip.** With one script for both commands, reopening the wizard splits the folder at the script's own directory (`…/engine/server`), not the recipe root. Cosmetic.

## Overlap findings

A Jira search of open `IR` issues for "bearer", "api key", "script arguments", "service.sh" and "stop script" returned nothing. Related closed work that this builds on: IRI-045 (serve runs as the cache user, ADR-0015), IRI-051 (folder + name composition), IR-152 (script path rules and head validation), IRI-144 (scope units, ADR-0017).
