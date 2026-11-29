# Branch: docs/semver-every-shipped-change

## Business context

The hub and the agents reported version 0.7.0 across 139 merged commits, including two epics (IR-303, IR-307) deployed to dev. The operator could not tell from a version which features or fixes a node runs. The operator asked that deployment and agent versions follow Semantic Versioning.

## What changed

- `docs/RELEASING.md` gains a versioning rule. Every PR that changes shipped behaviour bumps the lockstep version in the same PR, with a changelog entry: fix → PATCH, feature → MINOR, incompatible → MAJOR (MINOR while 0.x). The agent shares that version. Dev deploy tags carry it, and releases cut what is already versioned.
- `docs/DEVELOPMENT_PROCESS.md`, `AGENTS.md` and `docs/DEPLOYMENT.md` point to the rule.
- The `implement` skill bumps the version before committing.
- The `deploy-dev` skill derives the tag from the commit's version and refuses a deploy whose shipped code changed without a bump.

## Business rules and constraints

- Docs-, test-, CI- and process-only changes do not bump.
- One bump per PR, at the highest level it contains, and always above `main`.
- Two different deployed builds never share a version.

## Edge cases handled

- A PR covering several tickets bumps once.
- A branch overtaken by `main` re-bumps above it.
- A redeploy of the same build keeps the version and increments `<n>`.

## Integration impact

No code change. Agent version gates and the bundle check (ADR-0019) keep working, and now see increasing versions.

## Out of scope and follow-ups

- Catch-up bump: `main` still says 0.7.0 although it carries IR-303 and IR-307. The next shipped PR (or a dedicated version PR) should move it above 0.7.0 with the missing changelog entries.
- A CI check that fails a PR touching shipped code without a version bump (proposed, not built).

## Verification

`.agentic/bin/validate` passes; `.agentic/bin/docs-check` run before commit. The mirrored skills under `.agents/` match `.claude/`.

## Changelog

- docs: every shipped change bumps SemVer (process, skills, deployment docs).
