# Branch: feat/iri-184-serve-args-and-bearer-token

## Business context

The owner wants to serve the `pico-dgx-ds4/ds41f-4xgx10-switchless` recipe. Its engine is driven by one script with a subcommand (`engine/server/service.sh start`) and its API expects a bearer token. Irori could do neither: a setup stored one path per script and ran it with no arguments, and nothing could hold a token for Irori's own calls to an engine.

This branch carries the two stories of epic IR-300, one commit per ticket. Research: `tasks/research-serve-bearer-token-and-script-args.md`.

## What changed

### IR-301 / IRI-184: start and stop commands accept arguments

- The wizard's two script fields are now **Start command** and **Stop command**. Each takes the script, then optional arguments: `engine/server/service.sh start`.
- A relative path with folders in it is joined to the scripts folder. Before, it was ignored by the folder and then refused for not being absolute.
- The review step shows the script path and each argument as its own chip, so the operator sees exactly what will be passed.
- The setup detail shows the full commands.
- A stop always uses the arguments the run was started with, including after an agent restart.

### IR-302 / IRI-185: a setup can hold the engine's bearer token (ADR-0026)

- The wizard's Scripts step has an optional **API bearer token** field. The review step and the setup detail say whether a token is set.
- Irori sends the token on its own calls to that engine: the health probe and benchmarks. A token-protected engine now reads healthy with its model; before, it was detected but read "foreign".
- The token is never shown again. Editing a setup leaves the field empty: type a new token to replace it, or tick "Remove the stored token".
- A duplicated setup starts without a token, and says so.
- Changing or removing a token takes effect on the next probe. No agent restart.

## Business rules and constraints

- The token is stored encrypted and is write-only: nothing the hub serves or records contains it.
- It is not passed to the start and stop scripts, and Irori does not check tokens from clients. The engine's own configuration stays the source of the token.
- Visible ASCII without spaces, up to 512 characters. Typing "Bearer " in front is refused with a hint.
- A token is presented only while its setup is starting or running. Stopping the setup withdraws it.
- An engine started by hand on the setup's port is adopted as running by the hub and then receives the token too. The token goes to whatever answers that port on the head.
- The agent sends a token only to its own node's engine; the hub attaches one only to a loopback target.
- While editing, staging transfers saves the other fields early but never the token; the token changes only with the final Save.

- Arguments are words split on whitespace. Single or double quotes keep a word together. Nothing else is special: no shell runs the script, so `$VAR`, `;` and `*` are passed as written.
- At most 16 arguments per command, 256 characters each, no control characters.
- `test -x` on the head checks the script path only.
- A setup with arguments starts only on a head whose agent reports that it passes them on. An older agent would run the bare script, so the hub refuses the start and asks for an agent update.
- Arguments are shown in plain text in the setup, the audit trail and the run log. They are not a place for secrets.

## Edge cases handled

- An unclosed quote, an empty quoted argument, too many or too long arguments: each gets its own message under the field.
- A script path containing a space is quoted automatically when the setup is reopened for editing.
- A run record written before this change has no arguments and stops with none.
- A stored argument list that fails the contract is displayed as empty but refuses to start.
- Going back to the Scripts step from Review and leaving a half-quoted command cannot be saved: Save and Create & start name the command to fix.
- Before rolling the hub or an agent back, stop setups that carry arguments. Older code would run their bare script.

## Integration impact

- Database: migration `0032_setup_script_args` adds two columns with an empty-list default.
- Agent contract: `setup-start` carries `scriptStartArgs` / `scriptStopArgs`; the agent hello carries `scriptArgs: true`; `config-update` may carry `apiKey` per probed port.
- Database: migration `0033_setup_api_key` adds one nullable column.
- If the hub's `ENCRYPTION_KEY` changes, stored tokens must be re-entered.
- REST: `POST` / `PATCH /api/v1/setups` accept the two lists; reads return them.
- Head agents must be updated before a setup with arguments can start.

## Out of scope and follow-ups

- The agent sets no working directory for the script. If `service.sh` needs to run from the recipe folder, that is a follow-up on IR-301.
- Curated recipe entries carry no arguments.
- Irori does not authenticate clients at the capture proxy and does not export the token to scripts (ADR-0026 revisit triggers).
- The token has not been exercised against a real token-protected engine yet; that is the deploy check.

## Verification

- `pnpm build`: passed.
- `IRORI_TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54347/postgres pnpm test` against a disposable Postgres 17: core 171, db 16, proxy 24, web 639, agent 425, server 593, all passed.
- Server tests read the stored row and every setup read path and find no token; the agent test asserts the bearer header on every probe request.
- The agent test runs a real script with `start "two words" "$(touch pwned)" "*"` and reads back four untouched arguments; no `pwned` file appears.
- `pnpm lint` fails on `main` with 71 existing errors; the changed files add none.

## Changelog

- 2026-11-29: IR-302 / IRI-185 — third review (approve with nits): config re-sent only when a setup enters or leaves starting-or-running, not on every status flip; the lookup is best-effort.
- 2026-11-29: IR-302 / IRI-185 — second review: corrected the claim about hand-started engines (they are adopted and do receive the token), no token while stopping, config re-sent on every status write, stricter loopback test.
- 2026-11-29: IR-302 / IRI-185 — review fixes: token presented only while its setup is live, config re-sent on every liveness change, loopback enforced on hub and agent, early edit save never touches the token.
- 2026-11-29: IR-302 / IRI-185 — per-setup bearer token for Irori's probe and benchmarks (ADR-0026).
- 2026-11-29: IR-301 / IRI-184 — review fixes: no save path sends a command that did not parse; wider control-character rule; hub and transport tests; rollback caveat.
- 2026-11-29: IR-301 / IRI-184 — start and stop commands accept arguments.
