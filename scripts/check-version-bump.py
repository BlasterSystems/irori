#!/usr/bin/env python3
"""Fail a pull request that changes shipped code without a SemVer bump.

The versioning rule (docs/RELEASING.md): every PR that changes shipped
behaviour bumps the lockstep version in the same PR, with a CHANGELOG entry;
`packages/proxy` is versioned on its own. Docs/test/CI/process changes do not
bump.

Usage: check-version-bump.py --base <git-ref>
"""
import argparse
import json
import re
import subprocess
import sys

LOCKSTEP = [
    "package.json",
    "apps/server/package.json",
    "apps/web/package.json",
    "apps/agent/package.json",
    "packages/core/package.json",
    "packages/db/package.json",
]
PROXY = "packages/proxy/package.json"

# Paths whose changes ship to the hub, the web UI or the agents. The proxy is
# bundled into the agent and imported by the hub, so it ships too (it ALSO
# needs its own version bump). Dependencies and build configuration change
# the built output, so they count as well.
SHIPPED = re.compile(
    r"^(apps/(server|web|agent)/(src|public)/"
    r"|apps/web/index\.html$"
    r"|apps/(server|web|agent)/(vite\.config\.ts|tsconfig[^/]*\.json)$"
    r"|apps/agent/(build\.mjs|install-agent\.sh|irori-agent\.service)$"
    r"|packages/(core|db|proxy)/src/"
    r"|packages/(core|db|proxy)/tsconfig[^/]*\.json$"
    r"|packages/db/drizzle/"
    r"|pnpm-lock\.yaml$"
    r"|docker/"
    r"|deploy/(?!.*\.example$))"
)
PROXY_SHIPPED = re.compile(r"^packages/proxy/src/")
# Tests, and Markdown outside shipped sources (a NOTICE.md in src/ ships).
NOT_SHIPPED = re.compile(r"(\.test\.[cm]?[jt]s$|/test/|/__tests__/|^(?!.*/(src|public)/).*\.md$)")
PACKAGE_FILES = LOCKSTEP + [PROXY]


class CheckError(Exception):
    pass


def git(*args: str) -> str:
    r = subprocess.run(["git", "-c", "core.quotePath=false", *args], capture_output=True, text=True)
    if r.returncode != 0:
        raise CheckError(f"git {' '.join(args)} failed: {r.stderr.strip()}")
    return r.stdout


def manifest_at(ref: str | None, path: str) -> dict | None:
    try:
        text = git("show", f"{ref}:{path}") if ref else open(path, encoding="utf-8").read()
    except (CheckError, FileNotFoundError):
        return None
    try:
        return json.loads(text)
    except json.JSONDecodeError as e:
        raise CheckError(f"{path} at {ref or 'HEAD'} is not valid JSON: {e}") from e


def version_at(ref: str | None, path: str) -> str | None:
    m = manifest_at(ref, path)
    return None if m is None else m.get("version")


def parse(v: str | None, where: str) -> tuple[int, int, int]:
    m = re.match(r"^(\d+)\.(\d+)\.(\d+)$", v or "")
    if not m:
        raise CheckError(f"{where}: not a MAJOR.MINOR.PATCH version: {v!r}")
    return int(m[1]), int(m[2]), int(m[3])


def manifest_changed_beyond_version(ref: str, path: str) -> bool:
    """A package.json change other than its version (dependencies, scripts)."""
    before, now = manifest_at(ref, path), manifest_at(None, path)
    if before is None or now is None:
        return before != now
    strip = lambda m: {k: v for k, v in m.items() if k != "version"}
    return strip(before) != strip(now)


def check(base: str) -> list[str]:
    merge_base = git("merge-base", base, "HEAD").strip()
    raw = git("diff", "--name-only", "--no-renames", "-z", f"{merge_base}...HEAD")
    changed = [f for f in raw.split("\0") if f]
    errors: list[str] = []

    # The lockstep set must always agree.
    head = {p: version_at(None, p) for p in LOCKSTEP}
    if len(set(head.values())) != 1:
        errors.append("lockstep package.json versions disagree: " + ", ".join(f"{p}={v}" for p, v in head.items()))
    version = head["package.json"]
    parse(version, "package.json")

    shipped = [f for f in changed if SHIPPED.match(f) and not NOT_SHIPPED.search(f)]
    shipped += [p for p in PACKAGE_FILES if p in changed and manifest_changed_beyond_version(merge_base, p)]
    if shipped:
        before = version_at(merge_base, "package.json")
        if parse(version, "package.json") <= parse(before, f"package.json at {merge_base[:10]}"):
            errors.append(
                f"shipped code changed ({len(shipped)} files, e.g. {shipped[0]}) but the version is still {version} "
                f"(base {before}): bump PATCH for a fix, MINOR for a feature, MAJOR for an incompatible change "
                "in all lockstep package.json files (docs/RELEASING.md, versioning rule)"
            )
        changelog = open("CHANGELOG.md", encoding="utf-8").read()
        if not re.search(rf"^## \[{re.escape(version)}\]", changelog, re.M):
            errors.append(f"CHANGELOG.md has no '## [{version}]' section for this version")

    proxy_shipped = [f for f in changed if PROXY_SHIPPED.match(f) and not NOT_SHIPPED.search(f)]
    if proxy_shipped:
        before = parse(version_at(merge_base, PROXY), f"{PROXY} at {merge_base[:10]}")
        now = parse(version_at(None, PROXY), PROXY)
        if now <= before:
            errors.append(f"packages/proxy changed but its own version did not rise: bump {PROXY} as well")

    if not errors:
        print(f"version check: ok ({version}; {len(shipped)} shipped files changed)")
    return errors


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", required=True)
    base = ap.parse_args().base
    try:
        errors = check(base)
    except CheckError as e:
        errors = [str(e)]
    for e in errors:
        print(f"version check: {e}", file=sys.stderr)
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
