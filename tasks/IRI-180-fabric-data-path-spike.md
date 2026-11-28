# Task: IRI-180 — spike: measure the fabric data path for pushes and write ADR-0025

Jira: [IR-296](https://blastersystems.atlassian.net/browse/IR-296). Research:
`tasks/research-push-source-nearest-and-remediation-display.md` (D4, S4,
"Spike results").

## Objective

Find out what limits push throughput and decide, with numbers, how bulk push
data leaves ssh on the fabric.

## Product manager summary

- **One-liner:** Evidence and a proposed decision for a faster push data path.
- **User value:** A push that uses the fabric instead of 3 % of it.
- **Business impact:** Decides whether the transport work (IRI-181) is worth shipping.
- **Success metric:** A named ceiling and an ADR the owner can accept or reject.
- **Dependencies & constraints:** Needs shell access to the nodes for CPU and disk numbers, which this session did not have.

## Acceptance criteria

- [ ] Link rate, per-core CPU and disk write rate recorded on both nodes for today's push with 4, 8 and 16 streams. **Partly:** link rate for 4 streams only. No per-core CPU, no disk rate, no 8 or 16.
- [ ] The same model copied by hand over an rsync daemon on the fabric with 1, 4, 8 and 16 streams, with the same recordings, plus the time the validate step takes. **Not done on the fleet.** One loopback measurement on the workstation only.
- [x] The measured ceiling is named: link, CPU or disk. The link and TCP are ruled out by measurement (100 Gb/s with four plain TCP streams on one lane). The ceiling is on the hosts; whether the next limit is CPU or disk is not measured.
- [x] ADR-0025 proposed with those numbers: transport, listener lifetime and binding, secret handling, integrity check, switched-fabric position.

## Scope

### Included

- Measurements available from the hub and the workstation; ADR-0025 (Proposed); the write-up.

### Excluded

- Anything needing a shell on a Spark.

## Implementation plan

### Files to modify or create

- `docs/adr/0025-push-data-off-ssh-on-the-fabric.md`, `docs/adr/README.md`.
- `tasks/research-push-source-nearest-and-remediation-display.md` - "Spike results".

### Key changes

- One 10-second iperf3 link test was started through the hub on the idle DGX-3 ↔ DGX-2 link (no override; the hub's own guard confirmed nothing was running there).

### Test approach

- Not applicable (no production code).

## Plan

- [x] Understand requirements and inspect relevant code
- [x] Take the measurements reachable without node access
- [x] Write ADR-0025 as Proposed
- [ ] Take the node-side measurements (owner, or a session with node access)

## Architecture impact

- **ADR required:** Yes
- **Relevant ADRs:** ADR-0024, ADR-0014, ADR-0004
- **Proposed ADR:** ADR-0025 (Proposed)

## Deployment

- **Deploy-affecting:** No
- **Artifact invariant:** None
- **Functional probe:** None
- **Rollback:** None

## Validation evidence

- Hub link test `7a392178`: iperf3, 4 streams, 10 s, 100.05 / 93.79 Gb/s, 0 retransmits.
- Hub link tests of 2026-11-27: RDMA 109 Gb/s per lane on all four links.

## Review

- See the pull request.

## Completion summary

- **Technical decisions:** rsync daemon, one-shot, on the fabric; opt-in; ssh keeps control.
- **Known limitations:** Two of four acceptance criteria are not met. The ticket stays In Progress.
- **Deployment notes:** None.
- **Follow-ups:** Run on a Spark, during a push with 8 streams: `mpstat -P ALL 5` and `iostat -x 5` on both nodes; then repeat with `pushTransport: rsyncd` once modelctl 0.26.0 is released.
