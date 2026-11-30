# chore/iri-170-remove-omp-refract-hook

## Business context

Every omp session in this repo printed `handler timed out after 30000ms` at the end of every agent turn. The refract setup generated an omp `agent_end` hook (`.omp/hooks/post/refract-check.ts`) that runs the full `pnpm -r test` suite synchronously, but omp caps every extension event handler at a hard-coded 30 000 ms with no settings key (`EXTENSION_HANDLER_TIMEOUT_MS` in the extension runner; verified against the installed `@oh-my-pi/pi-coding-agent` bundle). The suite cannot finish inside that budget, so the hook was a guaranteed-error code path: it never completed, never delivered its failure warning, and each timed-out turn could leave a full test run burning CPU in the background. Serves nobody; IRI-170 removes it.

## What changed

- Deleted `.omp/hooks/post/refract-check.ts` (and the empty `.omp/hooks/` tree). No product code, build, or test surface changed.
- `docs/PLATFORM_SUPPORT.md`: omp's Agent-hooks cell and the agent-tooling table row now record the removal and the reason instead of claiming a 120 s run that the 30 s cap makes unreachable.
- `.refract.md`: records the hook removal, the reason, and a revisit trigger so a future refract repair does not silently restore the hook.
- `.agentic/manifest.json`: re-hashed `docs/PLATFORM_SUPPORT.md` so the `.agentic/bin/validate` CI gate passes (same treatment as the 2026-11-19 run).
- `docs/CONFIGURATION.md`: replaced the stale "end-of-turn test hooks fit the 120 s timeout" paragraph with the removal record, the omp 30 000 ms hard cap, and the revisit trigger.

## Business rules and constraints

- Agent setup changes go through the `refract` skill with an explicit diff approval (AGENTS.md rule 8); this run used refract v0.4.0 (`20ddd5a`) in update mode.
- Revisit trigger (recorded in `.refract.md`): reintroduce a synchronous omp hook only if omp ever exposes a configurable event-handler timeout.

## Edge cases handled

- The Claude Code Stop hook is not restored — it was already removed by the user on 2026-11-19 (`.claude/settings.json` is `{}`); the owner explicitly confirmed including that previously uncommitted removal in this PR on 2026-11-30 (approval prompt during preparation, restated on the record in the PR body). IRI-170's acceptance criteria predate that state and are corrected here.
- A git worktree checkout of an unrelated feature branch still carries its own copy of the hook file; it is intentionally untouched.

## Integration impact

- None on shipped behavior — no app or package code changes, so no SemVer bump (per `docs/RELEASING.md` / ADR for versioning: only shipped changes bump).
- `.agentic/bin/validate` (CI gate) passes again after the re-hash; the manifest never hashed the hook itself.
- Upstream follow-up (out of irori's tracker, see `tasks/research-refract-hook-timeout.md`): the refract omp template ignores the fixed 30 s handler cap and writes the same 120 s budget assumption as the Claude Code Stop hook.

## Out of scope and follow-ups

- Fire-and-forget or scope-limited omp hook variants (rejected in research).
- Fixing the refract omp template upstream (separate repo).
- Creating the Jira issue (IR-28x) from IRI-170 and the Claude Stop hook's own status.

## Verification

- `.agentic/bin/validate` → `Configuration validation passed` (failed with the stale hash before the re-hash — expected intermediate, now green).
- Manual omp turn end (ticket's test approach): headless `omp -p "Reply with exactly: OK"` in the repo → no `handler timed out`, exit 0.
- `process-check` on changed surfaces: no placeholders introduced, JSON parses, `docs/PLATFORM_SUPPORT.md` is the checklist's named exemption; untouched surfaces unchanged.
- `pnpm build` / `pnpm test`: no product file in the diff (git `--stat`), so no result change is possible; CI runs them on this PR.

## Changelog

- 2026-11-30: Removed the omp refract `agent_end` hook that could never fit omp's fixed 30 s extension-handler cap; aligned `.refract.md` and `docs/PLATFORM_SUPPORT.md`, re-hashed the agentic manifest (IRI-170).
- 2026-11-30: `docs/CONFIGURATION.md` — replaced the stale 120 s hook paragraph with the removal record, the omp handler-cap facts, and the revisit trigger; recorded the owner's confirmation of the Stop-hook removal; restored the lost "no permissions policy, `.env` reads not blocked" caveat into the PLATFORM_SUPPORT Permissions cells.
