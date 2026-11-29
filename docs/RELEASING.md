# Releasing

Use the `semantic-versioning` skill for version bumps, releases, and Git tags.

## Release contract

- Versions follow Semantic Versioning: `MAJOR.MINOR.PATCH`.
- Release tags are annotated and use `vMAJOR.MINOR.PATCH`.
- The changelog records user-visible changes.
- Tests and configured validators must pass before tagging.
- Publishing commits, tags, or packages requires separate explicit approval.

## Versioning rule: every shipped change moves the version

The hub version (`/healthz`, the UI footer) and the agent version (the agent
hello, the node pages) must say which features and fixes a build carries. A
version that stays the same across many merged features (as 0.7.0 did for 139
commits after v0.6.0) is a process violation.

- **Bump in the same PR.** Every pull request that changes shipped behaviour
  (hub, web, agent, or a shared package they ship) bumps the lockstep version
  in the six lockstep `package.json` files listed below. It also adds its
  `CHANGELOG.md` entry under that version's heading.
  - A bug fix bumps PATCH.
  - A feature bumps MINOR and resets PATCH.
  - An incompatible change bumps MAJOR. This covers the wire protocol between
    hub and agent, the API, persisted data, and configuration. While the major
    version is 0, a breaking change bumps MINOR and is called out as breaking
    in the changelog.
  - `packages/proxy` keeps its own version and is bumped the same way when it
    changes.
- **No bump** for changes that ship nothing: documentation, process, ADRs,
  tests, CI.
- **One PR, one bump.** A PR that covers several tickets bumps once, by the
  highest level it contains. If `main` moved to a version at or above the
  branch's, rebase and re-bump above it. Two different builds never share a
  version.
- **The agent follows the same version.** `apps/agent/package.json` is part of
  the lockstep set, so the agent a node runs reports the version of the build
  it came from. The hub's agent gates (`MIN_AGENT_VERSION`,
  `AGENT_UPDATE_MIN_VERSION`) and the bundle check (ADR-0019) compare these
  versions. A wire or capability change raises the agent version like any
  other change.
- **Deployments carry the version.** The dev deploy tag is
  `dev-<version>-<n>`, where `<version>` is the `package.json` version at the
  deployed commit and `<n>` counts redeploys of that same version. A commit
  that differs in shipped code from the last deployed one must carry a higher
  version, or the deploy is refused (see `deploy-dev`).
- **Enforced in CI.** The `version` job of the CI workflow (`ci.yml`) runs
  `scripts/check-version-bump.py` on every PR, against the PR base, and on
  every push to `main`, against the previous `main`. It fails when shipped
  code changed but the root version is not above the base.
  - Shipped code means: `apps/{server,web,agent}` sources, `public/`, build
    and TypeScript configuration and the agent installer;
    `packages/{core,db,proxy}` sources and migrations; dependency changes in
    any `package.json` or `pnpm-lock.yaml`; `docker/`; and `deploy/` except
    `*.example`.
  - Tests, developer scripts (`apps/*/scripts/`) and Markdown outside shipped
    sources are not shipped code.
  - A dependency update (for example a Dependabot PR) therefore needs a PATCH
    bump commit before merge.

  It also fails when the lockstep files disagree, when `CHANGELOG.md` has no
  section for the new version, or when `packages/proxy` changed without its
  own bump. A proxy change bumps both, because the agent bundles the proxy
  and the hub imports it.
- **Releases cut what is already versioned.** A `vX.Y.Z` tag marks a version
  already on `main` with its changelog. Moving `## [Unreleased]` entries under
  a version heading is part of each PR, not a separate release step.

## Repository configuration

1. **Authoritative version files:** six lockstep `package.json` `version` fields — root,
   `apps/{server,web,agent}`, and `packages/{core,db}` are bumped together;
   `packages/proxy` is versioned independently (currently `0.3.0`). The server
   reports its own version at `/healthz`.
2. **Derived references:** none generated — versions are read from the package
   files at build/boot time. Update `CHANGELOG.md` by hand.
3. **Required commands before tagging:** `pnpm typecheck`,
   `IRORI_TEST_DATABASE_URL=… pnpm -r test` (real Postgres),
   `pnpm build`, `.agentic/bin/validate`, `.agentic/bin/docs-check --strict`.
4. **Release branch:** `main` with linear history (rebase merges); tags are cut
   only from commits whose CI (`verify` + `docs-check`) is green on the PR. No
   protected-branch rules are configured (homelab, single operator) — green CI is
   the gate by convention.
5. **Registry/deploy in a release:** a `v*` tag triggers
   `.github/workflows/release.yml` — amd64-only GHCR images for the server and
   agent roles plus the agent bundle, installer, systemd unit, and SHA256SUMS
   release artifacts, built on the self-hosted runner (LXC 110; GitHub-hosted
   minutes are exhausted). Arm64 was dropped 2026-10-31 — the hub runs on x86,
   agents consume the arch-independent bundle via the hub, and no arm64 consumer
   exists; re-add `docker/setup-qemu-action` + `platforms: linux/amd64,linux/arm64`
   if an arm64 target appears. The dev VM deploy is a separate tag-gated `dev-*`
   pipeline (see `DEPLOYMENT.md`); production is not deployed yet (IR-10 epic).

Keep this file focused and link to detailed deployment documentation rather than duplicating it.

## Release checklist

1. Start from a clean Git worktree.
2. Review changes since the latest `v*` tag.
3. Confirm the version on `main` is the one to release. Per-PR bumps (see the
   versioning rule) mean it normally needs no further bump; propose one only if
   a merged change skipped its bump.
4. Check that the authoritative version sources and `CHANGELOG.md` agree.
5. Refresh generated artifacts.
6. Run all documented validation.
7. Review and confirm the release diff.
8. Create `chore(release): vX.Y.Z`.
9. Create annotated tag `vX.Y.Z`.
10. Verify the tagged version; push or publish only when explicitly requested.
