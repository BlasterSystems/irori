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

# Paths whose changes ship to the hub, the web UI or the agents.
SHIPPED = re.compile(
    r"^(apps/(server|web|agent)/(src|public|scripts)/"
    r"|apps/web/index\.html$"
    r"|apps/agent/(build\.mjs|install-agent\.sh|irori-agent\.service)$"
    r"|packages/(core|db)/src/"
    r"|packages/db/drizzle/"
    r"|docker/"
    r"|deploy/)"
)
PROXY_SHIPPED = re.compile(r"^packages/proxy/src/")
NOT_SHIPPED = re.compile(r"(\.test\.[cm]?[jt]s$|/test/|/__tests__/|\.md$)")


def git(*args: str) -> str:
    return subprocess.run(["git", *args], check=True, capture_output=True, text=True).stdout


def version_at(ref: str | None, path: str) -> str | None:
    try:
        text = git("show", f"{ref}:{path}") if ref else open(path, encoding="utf-8").read()
    except (subprocess.CalledProcessError, FileNotFoundError):
        return None
    return json.loads(text).get("version")


def parse(v: str) -> tuple[int, int, int]:
    m = re.match(r"^(\d+)\.(\d+)\.(\d+)$", v or "")
    if not m:
        raise ValueError(f"not a MAJOR.MINOR.PATCH version: {v!r}")
    return int(m[1]), int(m[2]), int(m[3])


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", required=True)
    base = ap.parse_args().base
    merge_base = git("merge-base", base, "HEAD").strip()
    changed = [f for f in git("diff", "--name-only", f"{merge_base}...HEAD").splitlines() if f]
    errors: list[str] = []

    # The lockstep set must always agree.
    head = {p: version_at(None, p) for p in LOCKSTEP}
    if len(set(head.values())) != 1:
        errors.append("lockstep package.json versions disagree: " + ", ".join(f"{p}={v}" for p, v in head.items()))
    version = head["package.json"]

    shipped = [f for f in changed if SHIPPED.match(f) and not NOT_SHIPPED.search(f)]
    if shipped:
        before = version_at(merge_base, "package.json")
        if before is not None and parse(version) <= parse(before):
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
        before = version_at(merge_base, PROXY)
        now = version_at(None, PROXY)
        if before is not None and parse(now) <= parse(before):
            errors.append(f"packages/proxy changed but its version is still {now}: bump {PROXY}")

    if errors:
        for e in errors:
            print(f"version check: {e}", file=sys.stderr)
        return 1
    print(f"version check: ok ({version}; {len(shipped)} shipped files changed)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
