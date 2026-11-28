# Task: IRI-181 — pushes move bulk data over the fabric transport instead of ssh

Jira: [IR-297](https://blastersystems.atlassian.net/browse/IR-297). Research:
`tasks/research-push-source-nearest-and-remediation-display.md` (D4, S5).
Decision record: ADR-0025 (Proposed).

## Objective

A push can send its bulk data through a one-shot rsync daemon on the fabric,
so its throughput is no longer capped by ssh.

## Product manager summary

- **One-liner:** An opt-in fast data path for pushes.
- **User value:** Shorter pushes on the fabric the fleet already has.
- **Business impact:** Unknown until measured on the fleet.
- **Success metric:** A reference push measurably faster than the ssh baseline.
- **Dependencies & constraints:** Ships switched off. Needs a modelctl 0.26.0 release and the owner's acceptance of ADR-0025 before it is switched on.

## Acceptance criteria

- [x] modelctl pushes bulk data through the one-shot fabric receiver and splits streams by size; control and publish stay on ssh. (modelctl branch `feat/push-rsyncd-transport`.)
- [x] The receiver refuses a connection without the transfer secret, writes nowhere outside the staging directory, and is gone after the transfer, a cancel, or the timeout. (Tested against a real rsync daemon on loopback.)
- [ ] irori pins the new modelctl and uses the transport for every push; a node on an older modelctl still pushes over ssh on the fabric. **Partly:** modelctl 0.26.0 is released (2026-11-28) and the agent's fallback pin is 0.26.0. irori uses the transport when `pushTransport` is `rsyncd`, the push is on a direct link and the source reports 0.26.0+; older nodes stay on ssh. The setting defaults to `ssh`, because the path is unencrypted and ADR-0025 is not accepted. The dev hub's runtime pin is not raised.
- [ ] A push of the reference model is measurably faster than the IRI-180 ssh baseline, with the number recorded in the task file. **Not done:** nothing is released or deployed.

## Scope

### Included

- modelctl: `receive-listen`, `push --transport rsyncd`, size-balanced streams, probe `transports`.
- irori: `pushTransport` network setting, version gate, hub decision at dispatch, agent flag, job sheet note, docs.

### Excluded

- Releasing modelctl, raising the pin, switching the setting on.
- A web control for the setting (the network settings have no web UI; it is set through `PUT /api/v1/settings/network`).

## Implementation plan

### Files to modify or create

- modelctl: `src/modelctl/receive_listen.py` (new), `src/modelctl/remote.py`, `src/modelctl/cli.py`, `src/modelctl/hf_cache.py`, `tests/test_push_rsyncd.py` (new), `README.md`, `CHANGELOG.md`, `SECURITY.md`.
- `packages/core/src/network.ts`, `packages/core/src/modelctl-pin.ts`.
- `apps/server/src/network-service.ts`, `apps/server/src/index.ts`.
- `apps/agent/src/modelctl.ts`.
- `apps/web/src/components/ModelsView.vue`.
- `docs/API.md`, `docs/SPEC.md`, `docs/CONFIGURATION.md`.

### Key changes

- The hub alone chooses the transport at the push dispatch point and drops any value a caller sent. Any doubt (setting unreadable, version unknown) means ssh.
- The listener's lifetime is the ssh session that started it.
- The transport is considered only on a direct link, and the metadata that verifies the files always travels over ssh.

### Test approach

- modelctl: unit tests for validation and stream balancing; a real rsync daemon on loopback for wrong secret, disallowed peer, read-back, another module, stdin close, timeout; a full push through the real receive CLI.
- irori: core gate tests; hub decision tests (setting, version, caller-supplied value, unreadable inputs); settings round-trip with a row written before the field existed; agent command test including hostile `transport` values.

## Plan

- [x] Understand requirements and inspect relevant code
- [x] Confirm architecture impact
- [x] Implement the smallest complete change
- [x] Add or update tests
- [x] Update documentation
- [x] Run validation
- [ ] Release modelctl 0.26.0, raise the pin, measure on the fleet (owner)

## Architecture impact

- **ADR required:** Yes
- **Relevant ADRs:** ADR-0024, ADR-0014, ADR-0011, ADR-0004
- **Proposed ADR:** ADR-0025 (Proposed)

## Deployment

- **Deploy-affecting:** Yes (hub, web, agent bundle), but inert until modelctl 0.26.0 is on the source and `pushTransport` is set to `rsyncd`.
- **Artifact invariant:** None
- **Functional probe:** With the setting on and 0.26.0 on both nodes, a push job's params show `transport: "rsyncd"` and its output says "over rsyncd (not encrypted)"; `ss -ltn` on the destination shows a listener on 18730+ only during the push.
- **Rollback:** `PUT /api/v1/settings/network {"pushTransport":"ssh"}`; or revert.

## Validation evidence

See the branch document.

## Review

See the pull requests (irori #162, modelctl).

## Completion summary

- **Technical decisions:** rsync daemon over a new protocol; opt-in; version-gated on the source only, because modelctl falls back for an older destination.
- **Known limitations:** Not measured on the fleet, and not run as root or on the fleet's rsync version. After a SIGKILL of the remote listener its spent secret file stays in the temp directory. A pre-release 0.26.0 build would pass the version gate. modelctl 0.26.0 was released on 2026-11-28 with the transport, matching `MODELCTL_PUSH_RSYNCD`. The ticket stays In Progress.
- **Deployment notes:** Port range 18730-18793 on the fabric addresses must be reachable between cabled Sparks (no firewall rule is added).
- **Follow-ups:** Fleet measurement; accept or reject ADR-0025.
