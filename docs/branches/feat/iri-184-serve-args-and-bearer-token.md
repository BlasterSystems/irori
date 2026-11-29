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

## Business rules and constraints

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
- Agent contract: `setup-start` carries `scriptStartArgs` / `scriptStopArgs`; the agent hello carries `scriptArgs: true`.
- REST: `POST` / `PATCH /api/v1/setups` accept the two lists; reads return them.
- Head agents must be updated before a setup with arguments can start.

## Out of scope and follow-ups

- The agent sets no working directory for the script. If `service.sh` needs to run from the recipe folder, that is a follow-up on IR-301.
- Curated recipe entries carry no arguments.

## Verification

- `pnpm build`: passed.
- `IRORI_TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54347/postgres pnpm test` against a disposable Postgres 17: core 167, db 16, proxy 24, web 636, agent 417, server 584, all passed.
- The agent test runs a real script with `start "two words" "$(touch pwned)" "*"` and reads back four untouched arguments; no `pwned` file appears.
- `pnpm lint` fails on `main` with 71 existing errors; the changed files add none.

## Changelog

- 2026-11-29: IR-301 / IRI-184 — review fixes: no save path sends a command that did not parse; wider control-character rule; hub and transport tests; rollback caveat.
- 2026-11-29: IR-301 / IRI-184 — start and stop commands accept arguments.
