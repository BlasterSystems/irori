# ADR-0025: Push bulk data leaves ssh for a one-shot rsync daemon on the fabric

- **Status:** Accepted
- **Date:** 2026-11-28
- **Decision owners:** Owner. Direction chosen in the IR-293 research session of 2026-11-28 (option 3, "a transport without ssh"); accepted on 2026-11-28 when the owner chose to enable the `rsyncd` transport on the dev hub, knowing the data is unencrypted on direct fabric cables. The fleet measurement is still outstanding (IR-296, IR-297).
- **Scope:** Push data path, modelctl integration boundary, a listener on Sparks, network settings
- **Tags:** network, roce, transfers, modelctl, security, jobs
- **Supersedes:** None
- **Superseded by:** None

## Context

A push moves hundreds of gigabytes between two Sparks over a fabric that tested at 109 Gb/s per lane with one RDMA stream and at 100 Gb/s with four plain TCP streams (hub link tests, 2026-11-27 and 2026-11-28). The same fabric carried the DGX-4 → DGX-1 push of 2026-11-28 at 7.1 Gb/s peak with four streams, about 1.7 Gb/s per stream.

A push stream is one `rsync` over one `ssh` connection (ADR-0004, ADR-0014). The gap between 25 Gb/s per plain TCP stream and 1.7 Gb/s per push stream is on the hosts, not on the link. More streams help in proportion (IR-295 raised the default to 8), but ssh cannot fill the link at any stream count the nodes can run.

ADR-0024 already guarantees that a push only travels on fabric addresses between two cabled Sparks.

This record changes the data path that ADR-0014 describes (one rsync over one ssh per stream) for pushes that opt in. ADR-0014's preflight, repair and key handling are untouched, and the ssh path stays the default.

Measurements and their limits are in `tasks/research-push-source-nearest-and-remediation-display.md` ("Spike results"). Two things were **not** measured, because the implementing session had no shell on the nodes: per-core CPU during a push, and the NVMe write ceiling. The owner accepted the decision without them on 2026-11-28; they remain open work on IR-296.

## Decision drivers

- Use the fabric the fleet has. A 475 GiB push should not take 17 to 24 minutes on a 200 Gb/s-class link.
- The control channel and its trust (ADR-0011 cache users, ADR-0014 transfer keys) already work; do not replace them.
- A listener on a node is a standing risk. It must exist only for a transfer and be reachable only by its peer.
- What is published must still be verified, whatever carried it.
- The owner must be able to turn it off without a release.

## Considered options

### Keep ssh, tune it

Balance streams by size, raise the stream count, pick an accelerated cipher. Cheap and safe. Size balancing is adopted here regardless. It does not remove the per-stream ceiling, so it cannot approach the link speed.

### rsync daemon, one-shot, on the fabric (selected)

Control stays on ssh; the bulk data goes to an rsync daemon the destination opens for that one transfer. Keeps the file-list and resume behaviour of today's push, needs no new package (rsync is already ensured by ADR-0014), and removes ssh from the data path. The data is not encrypted in transit.

### RDMA copy

The only option that could use the link fully. No packaged tool with resume and file lists exists on the nodes; it would mean new software on every Spark and a new protocol to verify. Kept as the next step if the spike's follow-up shows rsync itself is the ceiling.

### A permanent rsync or NFS service on each Spark

Rejected: a standing listener with standing credentials, for a transfer that happens a few times a week.

## Decision

1. **Control on ssh, data off ssh.** `modelctl push --transport rsyncd` keeps the handshake, the staging preparation and the final validate-and-publish on ssh. Only the bulk data moves to the daemon.
2. **One-shot listener.** Over that ssh channel modelctl starts `receive-listen` on the destination. It runs one rsync daemon per destination address, on a port from 18730 to 18793, and stops when the ssh session ends, on a signal, or at a hard timeout (6 hours by default). The daemon also dies with its parent process.
3. **Narrow by construction.** The daemon:
   - binds only the addresses the push dials, which ADR-0024 makes the destination's fabric addresses, and refuses a wildcard address;
   - accepts connections only from the address the source routes to it from (`hosts allow`, everything else denied);
   - serves one module, write-only, not listable, rooted at this transfer's staging directory, which must be a modelctl staging directory inside the cache;
   - requires a random per-transfer secret, sent on the ssh channel's stdin and never on a command line.
4. **What is published is verified against values the clear path could not alter.** Only the repository files travel through the daemon. The object metadata (`.modelctl.json`) and the retained Hugging Face ETags follow over ssh, after the listener is closed. `receive-cache` then verifies every file against those ETags before anything is published, as for an ssh push.
5. **Not encrypted, and only on a direct cable.** Model data crosses the fabric in clear. That is accepted for point-to-point fabric cables between Sparks the owner controls. The hub enforces it: the transport is considered only when every address the push dials is on a direct link. A push that ADR-0024 allows over a switched fabric subnet always stays on ssh, whatever the setting says.
6. **Opt-in, hub-decided.** A new network setting `pushTransport` (`ssh` by default, `rsyncd` to enable) is the switch. The hub alone sets the job's `transport` at dispatch, drops any value a caller sent, and uses `rsyncd` only when the setting is on, the push runs on a direct link, and the source's reported modelctl is 0.26.0 or newer. modelctl itself falls back to ssh for a destination on an older modelctl and when the listener cannot be opened.
7. **Streams are balanced by size** on both transports, so they finish together.

## Consequences

### Positive

- The per-stream ssh ceiling is gone from the data path. How much faster a push gets is to be measured on the fleet.
- No new package, no standing service, no new credential store. Private keys still never leave their node (ADR-0014).
- One setting turns it off; no release is needed to go back to ssh.

### Negative

- Model data is readable on the fabric while it moves.
- A second process and a listening port exist on the destination for the length of a push.
- modelctl gains a command that opens a network listener, which widens what must be reviewed there.

### Risks and mitigations

- *Another host on the fabric subnet connects to the listener.* It must be the allowed address and know a 48-byte random secret that only travelled over ssh. On a point-to-point cable there is no other host.
- *The listener outlives the push.* It is tied to the ssh session's stdin, to signals, to its parent's death and to a timeout. Each is tested in modelctl against the real command and a real daemon (stdin close, SIGTERM, SIGHUP, timeout, parent killed). Two gaps remain: when `receive-listen` is killed with SIGKILL its daemon stops but its private directory with the spent secret stays in the temp directory, and a connection already in flight is not cut. A half-dead ssh session that never closes stdin is ended by the timeout, 6 hours by default.
- *A local user on the destination holds the port range, or a firewall blocks it.* With no free port, modelctl falls back to ssh. A firewall between two cabled Sparks that drops ports 18730 to 18793 makes the push fail; the range is documented next to the setting.
- *The destination's cache user is root* (ADR-0011, unset = root). The daemon is told to keep root; without that rsync would drop to `nobody` and could not write the cache.
- *A writer escapes the staging directory.* The module path is validated to be a `<commit>-<selection>` staging directory of the cache, symlinks are munged, and the module is write-only. A modelctl test drives a hostile client against a real daemon (backup, temp and partial directories outside the module, `..` in the destination, a symlink out and a write through it) and finds nothing written outside. Whatever lands inside is validated before publication.
- *rsync daemon authentication is a challenge-response over a clear channel.* The secret is single-use and random; it authenticates a writer to a directory whose content is verified afterwards. It is not relied on for confidentiality.
- *The disks, not the link, become the limit.* Expected. The spike's open measurement decides whether more work is worthwhile.

## Implementation and validation

- modelctl 0.26.0 (`BlasterSystems/modelctl`): `receive-listen`, `push --transport rsyncd`, size-balanced streams, `transports` in the probe payload. Tests run a real rsync daemon on loopback: wrong secret, a peer that is not allowed, read-back, a second module, two addresses at once, a hostile writer, every way the listener can end, the ssh fallback, and a full push through the real receive CLI. They ran on rsync 3.5.0 as an unprivileged user; root and the fleet's rsync version are not covered.
- The gate constant `MODELCTL_PUSH_RSYNCD` is `0.26.0`, the modelctl release that carries the transport (2026-11-28). The agent reports only `major.minor.patch`, so a pre-release build of 0.26.0 would pass the gate.
- irori: `pushTransport` in the network settings, `pushTransportFor` and `MODELCTL_PUSH_RSYNCD` in `packages/core`, `applyPushTransport` at the push dispatch point, `--transport rsyncd` in the agent's push command.
- To validate before acceptance, on the fleet: raise the hub's modelctl pin to 0.26.0, set `pushTransport` to `rsyncd`, push the reference model between two cabled Sparks with 8 streams, and record link rate, per-core CPU and disk write rate next to the ssh baseline.

## Revisit triggers

- The fleet measurement shows no meaningful gain, or shows rsync itself as the ceiling (consider RDMA).
- A fabric that is switched and shared with hosts outside the owner's control.
- A need for confidentiality of model data in transit.

## References

- IR-296 / IRI-180 (spike), IR-297 / IRI-181; `tasks/research-push-source-nearest-and-remediation-display.md`
- [ADR-0024](0024-pushes-are-fabric-only.md), [ADR-0014](0014-self-provisioned-push-dependencies.md), [ADR-0011](0011-per-node-cache-user-transfers.md), [ADR-0004](0004-modelctl-as-supply-chain-engine.md), [ADR-0021](0021-fleet-network-topology-and-link-tests.md)
