# Task: IRI-184 (IR-301) — Start and stop commands accept arguments

## Objective

A serving setup can run a script with arguments, so one script can serve both commands (`engine/server/service.sh start` / `… stop`).

Ticket: [IR-301](https://blastersystems.atlassian.net/browse/IR-301), epic [IR-300](https://blastersystems.atlassian.net/browse/IR-300). Design: `tasks/research-serve-bearer-token-and-script-args.md`, section A.

## Product manager summary

- **One-liner:** Start and stop commands take arguments.
- **User value:** Recipes driven by one script with a subcommand can be served without writing wrapper scripts.
- **Business impact:** Unblocks the `pico-dgx-ds4` recipe on the fleet.
- **Success metric:** A setup with `service.sh start` / `service.sh stop` starts and stops from the Serve page.
- **Dependencies & constraints:** New agent bundle on the head; one additive migration.

## Acceptance criteria

- [x] A setup with start `…/service.sh` + `start` and stop `…/service.sh` + `stop` saves, starts and stops (agent test runs a real script both ways; server test checks the stored lists and the frame).
- [x] Typing `engine/server/service.sh start` with a recipe folder composes to the absolute path plus one argument, shown on the review step.
- [x] A quoted argument with spaces survives; no argument is shell-expanded (`$(touch pwned)`, `;`, `*` tested end to end on the agent).
- [x] A run started before an agent restart still stops with its recorded arguments.
- [x] Starting a setup with arguments on an agent that does not support them is refused with a clear message; setups without arguments behave as before.
- [x] Existing setups and curated recipe installs are unchanged (columns default to `[]`).
- [x] Tests: core limits, agent argv wrapped and unwrapped, stop from record, hub gate, web tokenizer and path composition.
- [x] Docs: `docs/API.md`, `docs/SPEC.md` §7.

## Scope

### Included

- `script_start_args` / `script_stop_args` on the setup row, the create/patch/info contracts and the `setup-start` frame.
- Agent spawn, run record and stop path.
- Wizard command fields, review step and setup detail.

### Excluded

- A working-directory setting. The agent still sets none. Open point on the ticket: confirm `service.sh` runs from another directory on dgx-1.
- Arguments for curated recipe entries.

## Implementation plan

### Files to modify or create

- `packages/core/src/setups.ts`, `job-messages.ts`, `agent-messages.ts` — `scriptArgsSchema`, fields, hello capability.
- `packages/db/src/schema.ts`, `packages/db/drizzle/0032_setup_script_args.sql`, journal — two jsonb columns.
- `apps/agent/src/setups.ts`, `transport.ts`, `main.ts` — argv, record, hello flag.
- `apps/server/src/setups-service.ts`, `hub.ts`, `index.ts`, `app.ts` — store, send, gate, audit summary.
- `apps/web/src/serve.ts`, `components/ServeView.vue` — `parseCommand`, `formatCommand`, folder join, wizard.

### Key changes

- Arguments are a structured list end to end. The only text parsing is in the wizard, and its result is shown before saving.
- No shell anywhere: the list is appended to the spawn argv, inside the runuser wrap.
- The gate is a hello capability (`scriptArgs`), not a version comparison.

### Test approach

- Unit tests per package; the agent test executes a real script and reads back the argv it received.

## Plan

- [x] Run the confidence-check readiness gate
- [x] Understand requirements and inspect relevant code
- [x] Confirm architecture impact
- [x] Implement the smallest complete change
- [x] Add or update tests
- [x] Update documentation
- [x] Run validation

## Readiness (confidence-check)

- Requirements: clear, from the ticket. One open point (working directory) is recorded and excluded.
- Impact: listed above. Old agents are the main downstream risk; handled by the capability gate.
- Tests: planned per package, including injection-shaped arguments.
- Security: arguments are operator input run by a root agent as the cache user. They never pass through a shell, are length and count limited, and reject control characters. The operator already chooses the script, so arguments add no new privilege.
- Data isolation: not applicable (single-tenant homelab, ADR-0002).
- Rollback: additive columns with defaults; revert the code and optionally drop the columns.
- Deployment: see below. No red flags.

## Architecture impact

- **ADR required:** No. A contract extension within ADR-0015 (serve execution) and ADR-0017 (scope units); the spawn shape is unchanged apart from trailing argv entries.
- **Relevant ADRs:** ADR-0015, ADR-0017.
- **Proposed ADR:** None.

## Deployment

- **Deploy-affecting:** Yes.
- **Artifact invariant:** the served agent bundle reports `scriptArgs: true` in its hello; migration `0032_setup_script_args` is recorded.
- **Functional probe:** create a setup with `service.sh start` / `service.sh stop` on an updated head, start it, stop it, and read both commands in the run log.
- **Rollback:** redeploy the previous image. The new columns are ignored by older code; setups that carry arguments would then run their bare script, so stop them first.

## Validation evidence

- Configuration validation: process-check — see Review.
- Tests: `IRORI_TEST_DATABASE_URL=… pnpm test` with a disposable Postgres 17 — core 167, db 16, proxy 24, web 636, agent 417, server 584, all passed.
- Build: `pnpm build` passed.
- Lint: `pnpm lint` fails on `main` with 71 errors; this change adds none (changed files checked).
- Documentation check: `docs/API.md` and `docs/SPEC.md` updated.

## Review

- Correctness: covered by the tests above.
- Security (security-check result): no CRITICAL or WARNING. Arguments always follow `--` and the script operand in the `systemd-run` / `runuser` / `env` argv, so none can be read as an option; no shell; length, count and control-character limits. INFO: arguments are plain text in the setup, audit trail and run log (documented: not for secrets).
- Data isolation and authorization: unchanged.
- Compatibility and migrations: additive; old agents refused only for setups with arguments.
- Tests: added in all four packages.
- Documentation and ADRs: API and SPEC updated; no ADR.
- Adversarial review (`quality-review` verdict; fresh context or self-review): fresh read-only context on commit `08ecc3f` — **approve with nits**, no BLOCK. One low WARN (a command with an unclosed quote could be saved by jumping back to Review through the step chips) and four NITs. Fixed in the follow-up commit: every save path now refuses a command that did not parse; the control-character rule also covers C1 and U+2028/2029; hub and transport tests cover the capability and the start/stop argument order; the rollback caveat is documented. The reviewer's fuzz of ~195,000 command round-trips found no failure. Not confirmed by the reviewer: `env` operand handling under the real `runuser` wrap (needs root; asserted on the argv array only).
- Residual risks: working directory (see Excluded). Rolling the hub or an agent back while a setup with arguments runs makes older code stop the bare script — stop such setups first.

## Completion summary

- **Technical decisions:**
  - Capability flag instead of the ticket's "minimum version": dev builds share one version number, so a version comparison cannot tell a new bundle from an old one. This follows the `scopeIsolation` precedent.
  - A relative name with a sub-path now joins the recipe folder. It used to pass through verbatim and then always fail the absolute-path rule, so no working setup changes.
  - A malformed stored argument list reads as empty for display but refuses a start.
- **Known limitations:** the command field has no escape character; a word containing both quote kinds must be written in two quoted pieces. A script path with a space must now be quoted in the wizard (existing ones are quoted automatically on edit).
- **Deployment notes:** update head agents before starting setups that use arguments.
- **Follow-ups:** working directory, if `service.sh` needs it.
