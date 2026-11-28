# Task: IRI-179 — push asks how many parallel streams to run (default 8)

Jira: [IR-295](https://blastersystems.atlassian.net/browse/IR-295). Research:
`tasks/research-push-source-nearest-and-remediation-display.md` (D3, S3).

## Objective

The owner chooses how many parallel rsync streams a push uses (modelctl
`--jobs`). The default becomes 8, and the hub validates the value.

## Product manager summary

- **One-liner:** Push asks for its parallel stream count; 8 by default.
- **User value:** A push can be tuned per transfer; throughput follows the stream count.
- **Business impact:** Roughly doubles today's push rate at the default (estimated from 1.7 Gb/s per stream, not measured with 8).
- **Success metric:** A push created from the Models page carries the chosen `jobs` value.
- **Dependencies & constraints:** None. Owner decisions of 2026-11-28: "jobs" means parallel streams of the same transfer; default 8; setup transfers have no UI for it.

## Acceptance criteria

- [x] Push on the Models page opens a prompt with a "Parallel jobs" field, 1 to 16, default 8, pre-filled with the last value used in this browser.
- [x] The job is created with the chosen value and its sheet shows it (the sheet's existing stream line reads `params.jobs`).
- [x] The prompt says percent progress is shown only with one job.
- [x] The hub refuses a push whose `jobs` is not an integer from 1 to 16 and uses 8 when it is absent.
- [x] Setup transfer pushes run with 8 and show no prompt.
- [x] Cancelling the prompt creates no job.

## Scope

### Included

- Shared constants and `pushStreamsOf` in `packages/core`; hub validation in `jobs.create`; inline prompt in the Models detail drawer; setup transfers and the agent fallback move to 8; docs and tests.

### Excluded

- A stream-count control for setup transfers (owner: no UI).
- Measuring the effect of 8 or 16 streams (IRI-180).

## Implementation plan

### Files to modify or create

- `packages/core/src/jobs.ts` - `PUSH_STREAMS_DEFAULT/MIN/MAX`, `pushStreamsOf`.
- `apps/server/src/jobs-service.ts` - validate at dispatch; default stream count for progress parsing.
- `apps/server/src/setups-service.ts` - push stages use the default.
- `apps/web/src/models.ts`, `apps/web/src/jobs.ts`, `apps/web/src/components/ModelsView.vue` - prompt, remembered value.
- `apps/agent/src/modelctl.ts` - fallback for a pre-IRI-179 hub.
- `docs/API.md`, `docs/SPEC.md`.

### Key changes

- One validation point for every push entry point. Out-of-range values are refused, not clamped, so a caller never gets a different count than it asked for.
- The prompt renders inline in the detail drawer (no stacked modal, IRI-043) and is neutral, not thread-coloured: a push is not destructive.

### Test approach

- Core unit test for `pushStreamsOf`; db-gated dispatch test (default, chosen, refused values, no job created); web helper tests for the remembered value and the field; markup test for the prompt; agent default test.

## Plan

- [x] Run the confidence-check readiness gate
- [x] Understand requirements and inspect relevant code
- [x] Confirm architecture impact
- [x] Implement the smallest complete change
- [x] Add or update tests
- [x] Update documentation
- [x] Run validation

## Architecture impact

- **ADR required:** No
- **Relevant ADRs:** ADR-0014 (push job), ADR-0004
- **Proposed ADR:** None

## Deployment

- **Deploy-affecting:** Yes (hub and web). The agent fallback rides the next agent bundle; old agents receive the value from the hub.
- **Artifact invariant:** None
- **Functional probe:** Push from the Models page with 2 jobs; the job's params show `jobs: 2`. `POST` a push with `jobs: 17` answers 409.
- **Rollback:** Revert the commit.

## Validation evidence

See `docs/branches/feat/iri-177-fabric-only-pushes.md`.

## Review

See the branch document and the pull request.

## Completion summary

- **Technical decisions:** Refuse instead of clamp. Remembered value is per browser, not a fleet setting (the owner asked to be asked per push).
- **Known limitations:** With more than one stream the job shows no percentage, as before. The stream count is still capped by the number of files (modelctl).
- **Deployment notes:** Hub and web.
- **Follow-ups:** IRI-180 measures 4, 8 and 16 streams.
