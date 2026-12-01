<!--
Task: IR-xxx (the Jira key) — a `tasks/IR-NNN-short-title.md` file (template:
`tasks/task-template.md`)
-->

## What

<!-- One paragraph: what changed and why. -->

## Validation

- [ ] `pnpm typecheck`
- [ ] `pnpm test`
- [ ] `pnpm build`
- [ ] `.agentic/bin/validate`
- [ ] `.agentic/bin/docs-check`
- [ ] `pnpm coverage` (when touching covered code — thresholds hold)
- [ ] UI change: verified at 390 px, light + dark, mockup parity
- [ ] Docs / `CHANGELOG.md` updated when behavior changed
