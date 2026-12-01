# chore/refract-v0.5.0

## Business context

The agent process (skills, `AGENTS.md`, process docs) comes from refract. This branch upgrades it from v0.4.0 (`20ddd5a`) to v0.5.0 (`c621db0`) in update mode. v0.5.0 fixes the omp hook problem that IRI-170 worked around: the new hook runs the test command in the background instead of holding omp's 30 s event handler. It also adds an independent adversarial-reviewer subagent for the `quality-review` step and tightens the deploy and commit skills.

## What changed

- **Ticket convention**: task identifiers are now `IR-<number>`, tracked in Jira project IR (was `IRI-<number>`). `AGENTS.md` also names the default branch, `main`.
- **omp hook re-enabled**: refract's omp `agent_end` hook (`refract-check.ts`) starts `pnpm test` in the background (120 s timeout). It keeps one run in flight plus one queued follow-up, warns on failure or timeout, and never blocks a turn. The Claude Code Stop hook stays off.
- **New subagent** `adversarial-reviewer` for Claude Code (may run tests, asking first) and omp (read-only).
- **Skills**: `deploy-dev`, `deploy-prd`, and `hotfix` are now user-only (`disable-model-invocation: true`). `deploy-dev` reads `docs/DEPLOYMENT.md` from `origin/main`, the trusted copy, and keeps irori's `dev-<version>-<n>` tag and version gate. `hotfix` now runs `docs-check` and `quality-review`. `commit` may reuse fresh check results and names branch documents with `/` replaced by `-`. `implement` re-runs checks after review fixes and keeps irori's SemVer-bump step. `refract` verifies its source and release before upgrading.
- **Docs**: v0.5.0 wording in `docs/README.md` (Configuration link kept), `DEVELOPMENT_PROCESS.md`, `PLATFORM_SUPPORT.md`, `SECURITY_AUDIT.md`, `TASK_BREAKDOWN.md`, `branches/README.md`, and `tasks/task-template.md`. `TASK_BREAKDOWN.md` moves from tier T1 to T3.
- `.refract.md` rewritten in format 1: release with commit SHA, new facts, and `kept (base …)` rows for files the project edited.
- `.agentic/manifest.json`: re-hashed `docs/PLATFORM_SUPPORT.md` so the `.agentic/bin/validate` CI gate passes.

## Business rules and constraints

- Every change to an existing file was shown as a diff and approved by the owner (refract BOOTSTRAP rule 2).
- Project edits to refract files were kept. Where the v0.4.0 base could be verified (`implement`, `RELEASING.md`), they went through a three-way merge. The rest (`AGENTS.md`, `DEVELOPMENT_PROCESS.md`, `PLATFORM_SUPPORT.md`) were hand-merged, because their recorded hashes already included the 2026-11-19 follow-ups.
- No shipped behaviour changes, so there is no SemVer bump.

## Edge cases handled

- `docs/README.md` matched its recorded hash, but that hash included the project's Configuration link, so a plain replace would have dropped it; the link is kept.
- The `deploy-dev` merge conflict (step 4) keeps irori's tag rule and uses the policy's remote.
- The Claude Code skills folder stays an identical copy of `.agents/skills`, because omp ranks it first.

## Integration impact

- Agents now cite `IR-<n>` in task files, branches, and commits. Older `IRI-<n>` files remain as history. The PR template, `CONTRIBUTING.md`, and `docs/PLAN.md` say the same.
- omp sessions show a warning toast when `pnpm test` fails after a turn.

## Out of scope and follow-ups

- Some pre-existing task and branch docs name platform folders and fail process-check's provider-neutrality check (not caused by this branch).
- The omp hook is tested upstream only against a mocked omp API. Confirm it in a live omp session.

## Verification

- `.agentic/bin/validate` → `Configuration validation passed`.
- process-check (v0.5.0 source checklist): no problems introduced. The only findings are the pre-existing neutrality mentions above. (An adversarial review caught this document itself naming platform folders; it was reworded.)
- `pnpm test` → exit 0 (agent 454 passed; server 396 passed, 220 skipped without the local Postgres on 54347).

## Changelog

- 2026-12-01: `.refract.md` records only the canonical source URL, without the local clone path, so the `refract` skill's source check matches it.
- 2026-12-01: Second review: `docs/CONFIGURATION.md` no longer says both turn-end hooks are removed. It describes the omp background hook and its timeout caveat, and its PLATFORM_SUPPORT link points to the renamed v0.5.0 heading. Fixed a missing full stop in this document.
- 2026-12-01: Review fixes: the PR template, CONTRIBUTING and PLAN now use the `IR-<number>` prefix (older `IRI-*` files are history); PLATFORM_SUPPORT notes that the omp hook's 120 s timeout can give a false "timed out" when the agent runs `pnpm test` at the same time; this document no longer names platform folders.
- 2026-12-01: Upgraded refract v0.4.0 → v0.5.0: IR ticket convention, omp background test hook, adversarial-reviewer subagent, updated skills and docs, `.refract.md` format 1.
