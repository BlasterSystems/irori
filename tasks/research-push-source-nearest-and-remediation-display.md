# Research: pushes always start from DGX-4, and a self-healed push shows FAILED

## Tracker target

Jira project **IR** (local task id `IRI-<n>`), resolved from `AGENTS.md`
(task convention), recent commit subjects (`IR-291 / IRI-175`), and the
project memory note on the mcp-atlassian server. Next free local ids:
IRI-177 to IRI-181 (IRI-176 is the last one used in `tasks/` and `git log`).

**Tickets (created 2026-11-28, in IR Sprint 6):**

| Local id | Jira | Story |
|---|---|---|
| IRI-177 | [IR-293](https://blastersystems.atlassian.net/browse/IR-293) | S1: pushes are fabric-only and start from a cabled neighbour |
| IRI-178 | [IR-294](https://blastersystems.atlassian.net/browse/IR-294) | S2: a self-healed push is shown as one push |
| IRI-179 | [IR-295](https://blastersystems.atlassian.net/browse/IR-295) | S3: push asks how many parallel streams to run |
| IRI-180 | [IR-296](https://blastersystems.atlassian.net/browse/IR-296) | S4: spike, fabric data path and ADR-0025 |
| IRI-181 | [IR-297](https://blastersystems.atlassian.net/browse/IR-297) | S5: pushes move bulk data over the fabric transport (blocked by IR-296) |

## Summary

Two separate problems showed up in one screenshot on 2026-11-28.

1. **The push source ignores the cabling.** The hub lists the nodes that
   hold a model in database order and the UI takes the first one. For
   DeepSeek-V4.1-Flash-1017 that list is `[DGX-4, DGX-3]` for every target.
   DGX-4 is cabled to DGX-1, so that push is right by luck. DGX-4 is not
   cabled to DGX-2 (DGX-3 is), so the DGX-2 push leaves the fabric and
   runs over the management LAN. Both pushes also queue on the same relay,
   which is why both rows read "Busy".
2. **The FAILED sheet is the first half of a push that healed itself.** The
   first push job failed its preflight in 1 s because one of DGX-1's two
   fabric addresses had no pinned host key on DGX-4. The hub wired the pair
   in 6 s and started a second push job, which is the one running. The
   sheet stays on the first job id, so it keeps showing FAILED. The same
   gap makes a setup transfer stage fail for good while its re-push runs
   untracked.

Owner decisions on 2026-11-28, after the first draft of this document:

- **A push never goes over Ethernet.** A push runs only between two nodes
  joined by an up fabric link. The LAN fallbacks are removed.
- **The push asks how many parallel jobs to run** instead of always
  using 4. "Jobs" means modelctl's `--jobs`: the parallel rsync streams of
  one transfer (confirmed by the owner).
- **The default is 8 streams.** Setup transfers use 8 with no prompt.
- **A sync from the NAS store is the only transfer allowed on Ethernet.**
- **Bulk push data should leave ssh** so a push can use the link (option 3
  of D4).

None of this needs a schema change. Four stories and one spike are
proposed, plus two ADRs (one amends ADR-0021, one covers the new fabric
data path).

## Current state (evidence)

### Live fleet (dev hub, read 2026-11-28 ~21:00 UTC)

- `GET /api/v1/network/topology`: four links, two lanes up each, no
  switches. The ring is DGX-1 ↔ DGX-2 ↔ DGX-3 ↔ DGX-4 ↔ DGX-1.

  | Link | Subnets |
  |---|---|
  | DGX-1 ↔ DGX-2 | 10.100.112.0/24, 10.100.113.0/24 |
  | DGX-2 ↔ DGX-3 | 10.100.114.0/24, 10.100.115.0/24 |
  | DGX-3 ↔ DGX-4 | 10.100.116.0/24, 10.100.117.0/24 |
  | DGX-4 ↔ DGX-1 | 10.100.118.0/24, 10.100.119.0/24 |

  DGX-1/DGX-3 and DGX-2/DGX-4 are the two pairs with a third node between
  them. Every node is registered by a management-LAN host
  (`push-not-on-fabric` warning).
- `GET /api/v1/placement?model=DeepSeek-V4.1-Flash-1017`: DGX-1 → `push`,
  `viaNodeIds: [DGX-4, DGX-3]`; DGX-2 → `push`, `viaNodeIds: [DGX-4, DGX-3]`.
- `GET /api/v1/jobs` (all on DGX-4 unless noted):

  | Time (UTC) | Job | Status | Notes |
  |---|---|---|---|
  | 18:40:34 → 19:19:21 | push `ef111e95` | canceled | hosts `piresbruno@dgx2.as267.com`: DGX-4 → DGX-2 over the LAN, 39 min, no `_lanHosts` (no fabric link found) |
  | 19:19:36 → :37 | push `d0f0f492` | failed | DGX-4 → DGX-3, fabric hosts .116.2/.117.2, preflight |
  | 19:19:37 → :43 | key-ensure, key-authorize (DGX-3), 2 × hostkey-pin | succeeded | remediation |
  | 19:19:45 → 19:43:29 | push `8ac6d7a1` | succeeded | `_remediated: true`, 475 GiB in 24 min |
  | 20:54:24 → :25 | push `92ed1ee7` | **failed** | DGX-4 → DGX-1, fabric hosts .118.1/.119.1: the job in the screenshot |
  | 20:54:25 → :31 | key-ensure, key-authorize (DGX-1), 2 × hostkey-pin | succeeded | remediation |
  | 20:54:33 → | push `183c7202` | running | `_remediated: true`: the push that "started executing afterwards" |

### Why the source is always DGX-4

- `planPlacement` builds `viaNodeIds` as online holders first, then offline
  holders, each in the order of `availableOn`. Nothing else ranks them
  (`packages/core/src/catalog.ts:186-189`).
- `availableOn` comes from `presentNodesFor`, a `Set` filled from
  `node_models` rows and then the inventory cache, with no `ORDER BY`
  (`apps/server/src/app.ts:2002-2006`,
  `apps/server/src/jobs-service.ts:817-828`). The order is whatever
  Postgres returns, and it is the same list for every target.
- The web UI dispatches on the first entry and labels the row with it
  (`apps/web/src/components/ModelsView.vue:1551`, `:1110-1111`, `:1526`).
  The busy check also reads only the first entry (`:1029`).
- Setup transfers have the same blind spot: pass 2 takes the first holder
  in node-list order (`apps/server/src/setups-service.ts:1047-1049`).
- The fabric rewrite runs after the source is chosen. It swaps the
  registry host for fabric addresses only when the chosen source and the
  destination share a link, and otherwise leaves the LAN host in place
  (`apps/server/src/network-service.ts:137-165`,
  `packages/core/src/network-topology.ts:508-518`). ADR-0021 decision 6
  says exactly this ("otherwise it keeps `node.host`",
  `docs/adr/0021-fleet-network-topology-and-link-tests.md:117-120`). So the
  topology is used to address a push, never to choose its source.

### Where a push can reach Ethernet today

- No fabric link between source and destination: the rewrite leaves the
  registry host in place and the push runs over the LAN
  (`apps/server/src/network-service.ts:156-157`). Job `ef111e95` is this
  case.
- Fabric destination unreachable in the preflight: the hub re-creates the
  push once on the registry hosts kept in `_lanHosts`
  (`apps/server/src/push-remediation.ts:51-57`,
  `apps/server/src/jobs-service.ts:681-684`).
- Topology unavailable: the rewrite returns the params untouched
  (`apps/server/src/network-service.ts:162-164`).
- Nodes on a switched fabric subnet: `fabricHostsFor` reads links only, so
  switch members get no fabric address and fall to the LAN
  (`packages/core/src/network-topology.ts:508-518`). This fleet has no
  switch; the code path exists.
- The web UI sends the registry host and the hub rewrites it
  (`apps/web/src/components/ModelsView.vue:1551`). Nothing on the hub
  refuses a push that stayed on the registry host.

### How the job count is set today

- The Models page sends `jobs: 4` with no prompt
  (`apps/web/src/components/ModelsView.vue:1551`). Setup transfers do the
  same (`apps/server/src/setups-service.ts:1056`).
- The agent falls back to 4 when the param is missing and floors the value
  (`apps/agent/src/modelctl.ts:374-377`, `:165`). Neither the hub nor the
  agent sets an upper bound for a push. Downloads cap the same setting at
  1 to 16 (`packages/core/src/downloads.ts:32`).
- With more than one stream the hub does not parse a percentage, because
  the per-stream progress lines interleave
  (`apps/server/src/jobs-service.ts:284-293`, `:590-592`). A single-stream
  push is the only one that shows percent progress.

### Why a push does not reach the link speed

Measured on the DGX-4 → DGX-1 push `183c7202` (4 streams, both lanes), from
`GET /api/v1/network/links/<id>/history` and the job output:

| Time (UTC) | Link rate | Reading |
|---|---|---|
| 20:55 | 6.6 Gb/s (peak 7.1) | four streams running |
| 20:57 to 21:02 | 3.8 to 5.4 Gb/s | streams finishing one by one |
| 21:03 to 21:10 | 3.2 to 3.6 Gb/s | two streams left |
| last lines of output | 207 to 210 MB/s on one stream | about 1.7 Gb/s per stream |

- Each stream holds a steady 1.7 Gb/s or so, and the link rate steps down
  as streams finish. Throughput follows the stream count.
- The link is not the limit. The hub's own link tests measured 109 Gb/s
  per lane with one RDMA stream on all four links (2026-11-27,
  `GET /api/v1/network/tests`). Two lanes give the 200 Gb/s class figure.
  The push used 3 % of that.
- A stream is one `rsync` over one `ssh` connection
  (`~/source/modelctl/src/modelctl/remote.py:376-392`, modelctl v0.25.1).
  `[INFERENCE]` The 1.7 Gb/s ceiling is one CPU core doing ssh encryption
  and rsync's own checksumming; CPU load during the push was not captured.
- Streams are split by file, round-robin, not by size
  (`remote.py:363-364`). In this push one stream carried about 176 GB and
  others about 73 GB, so the last third of the transfer ran on two
  streams and then one.
- The stream count is capped by the number of files (`remote.py:363`).

So the owner's reading is right in direction: more streams is more speed.
It is not enough to reach the link speed. At about 1.7 Gb/s per stream,
8 streams give roughly 13 Gb/s and 16 give roughly 27 Gb/s if the disks
keep up (`[INFERENCE]`, not measured), and the uneven split wastes part of
that. rsync over ssh cannot fill a 200 Gb/s link.

### Why FAILED is shown

- The agent's push script probes every destination address with
  `StrictHostKeyChecking=yes` and exits 1 with `IRORI_PUSH_BLOCKED=` on any
  gap (`apps/agent/src/modelctl.ts:117-163`). A fabric push has one address
  per lane, and each address needs its own `known_hosts` entry.
- The hub's settle hook hands a failed push with a provisionable gap to the
  remediator (`apps/server/src/jobs-service.ts:670-690`), which wires keys
  and host keys and then **creates a new push job** with `_remediated: true`
  (`apps/server/src/push-remediation.ts:95-125`). This is the reactive
  design ADR-0014 chose
  (`docs/adr/0014-self-provisioned-push-dependencies.md:45`).
- The first job stays `failed`. Nothing links it to its successor: no
  field on either job, no event.
- The web sheet polls one job id and stops at a terminal status
  (`apps/web/src/components/ModelsView.vue:1168-1207`). It never learns
  about the re-push.
- The preflight line says "the hub wires the pair automatically **on the
  next push**" (`apps/agent/src/modelctl.ts:130-132`). The hub wires it
  immediately and re-runs the push itself, so the wording points the
  reader at an action they do not need to take.
- Setup transfers: a stage waits on the job id it created and takes that
  job's result as final (`apps/server/src/setups-service.ts:371-386`). A
  preflight failure marks the stage failed and skips the rest of that
  target's chain while the re-push runs outside the transfer. Read from the
  code; not reproduced live.
- `[INFERENCE]` 10.100.118.1 answered "ok" while 10.100.119.1 was not
  pinned because something earlier pinned only the first address (a manual
  ssh or a push made while one lane was known). The job history does not
  show which.

## Gap analysis

| # | Gap | Effect |
|---|---|---|
| G1 | Push source order is database order, not fabric distance | Half the ring's pushes leave the 200 GbE fabric for the LAN |
| G2 | The same first holder is offered for every target | Pushes that could run in parallel on two relays queue on one |
| G3 | Four code paths let a push run over Ethernet, and the hub refuses none of them | Contradicts the owner rule "never push through Ethernet" |
| G4 | A remediated push is two unlinked jobs | Sheet shows FAILED for a push that is running |
| G5 | Setup transfer stages do not follow the re-push | Stage fails and the chain is skipped although the model arrives |
| G6 | Preflight copy says "on the next push" | Suggests a manual retry |
| G8 | A push tops out near 1.7 Gb/s per stream and splits streams unevenly | 475 GiB takes 17 to 24 min on a link that tested at 109 Gb/s per lane |
| G7 | The push job count is fixed at 4 and unbounded on the hub | The owner cannot tune a push; a bad API value reaches modelctl |

## Proposed design

### D1: pushes are fabric-only and start from a cabled neighbour

**Rule.** A node can push a model to a target only when the topology shows
an up fabric path between the two: a direct link with at least one lane up,
or a shared switched fabric subnet. Everything else is not a push route.

**Source choice.** One pure helper in
`packages/core/src/network-topology.ts` returns, for a target, the holders
that satisfy the rule, ordered by most up lanes, then idle before busy,
then node name. `planPlacement` stays pure: the placement route and the
setup-transfer planner pass it only those holders.

**When no cabled neighbour holds the model.** The planner falls through to
what it already does without a reachable holder: `sync` from the store when
the node mounts it and can read the link, otherwise `unavailable`. The
reason names the way out, for example "no cabled neighbour holds this
model: push it to DGX-1 or DGX-3 first".

**Enforcement on the hub.** The check sits in `jobs.create`, the single
dispatch point, next to the store-write rule. A push whose destination has
no fabric address from the source is refused with a `JobDispatchError`.
This covers the UI, setup transfers and the generic jobs endpoint. The
`_lanHosts` retry is removed: a fabric destination that does not answer
fails with its classified preflight line. With the topology unavailable the
push is refused rather than sent over the LAN.

**Switched fabrics.** `fabricHostsFor` also returns the destination's
address on a shared switch subnet, so the rule does not strand a switched
cluster.

**Setup transfers.** Pass 2 plans in waves: targets cabled to a holder are
pushed first and count as holders for the next wave. On this ring a model
held only by DGX-4 reaches DGX-1 and DGX-3 in wave one and DGX-2 in wave
two, all on the fabric. A target no wave reaches keeps today's fallbacks
(store sync, then HF download).

**UI.** The row shows "via DGX-3" as today. The LAN label from the first
draft is dropped because that route no longer exists.

Expected result on this fleet: DGX-1 ← DGX-4 and DGX-2 ← DGX-3, in
parallel.

Rejected alternatives:

- **Rank only, keep the LAN push as a labelled fallback** (first draft).
  Rejected by the owner.
- **Sort or filter in the web UI.** Setup transfers and the API would
  still reach the LAN.
- **Automatic multi-hop from the Models page** (DGX-4 → DGX-3 → DGX-2 on
  one click). It leaves a 475 GiB copy on a node the owner did not pick.
  Setup transfers get the waves because every node in them is a chosen
  target.

### D2: a remediated push reads as one operation

Keep ADR-0014's reactive wire. Add the missing link between the two jobs:

- The re-push carries `_retryOf: <failed job id>` in its params (same
  pattern as `_remediated`, no schema change).
- The hub keeps the remediation state per failed job in memory
  (`wiring` → `retried: <new job id>` or `gave-up`) and returns it with the
  job view and the job SSE frame. After a hub restart the state is absent
  and the job reads as plain FAILED, which is today's behaviour.
- The job sheet shows a neutral "WIRING" chip instead of FAILED while the
  state is `wiring`, and moves to the new job when it is `retried`. A
  `gave-up` job shows FAILED with the reason.
- The remediator notifies the setup-transfer runner, which re-keys the
  stage to the new job id instead of failing it.
- The preflight lines change to "the hub is wiring the pair and will
  re-run this push". This is an agent change, so it ships with the next
  agent bundle rather than forcing one.

Rejected alternatives:

- **Wire every pair before the first push (proactive).** ADR-0014 rejected
  persisted link state for its schema cost, and a probe-first job would
  slow every push to save one second on the first.
- **Mark the first job succeeded.** It did fail; the history should say so.
- **Derive "wiring" in the browser from the output text.** It would break
  when the copy changes and would not fix setup transfers.

### D3: the push asks for the number of parallel jobs

- Clicking Push opens a small confirm with one number field, "Parallel
  jobs", 1 to 16, default 8. The last value used is remembered in the
  browser, like the page's other remembered choices.
- The confirm states that a single job shows percent progress and several
  jobs do not.
- The hub validates `jobs` on every push at dispatch: an integer from 1 to
  16, 8 when absent. Out-of-range values are refused, not clamped.
- Setup transfers push with 8 and have no UI for it (owner decision).
- The default lives in one shared constant in `packages/core`, read by the
  web prompt, the hub and the setup-transfer planner. The agent's own
  fallback of 4 (`apps/agent/src/modelctl.ts:377`) is no longer reached,
  because the hub always sends a value; it moves to 8 with the next agent
  bundle.

Rejected alternative: a fleet-wide setting instead of a prompt. The owner
asked to be asked per push.

### D4: bulk data leaves ssh on the fabric (owner chose option 3)

Three options were on the table: balance streams by size, use a cheaper
ssh cipher, or move the data off ssh. On 2026-11-28 the owner chose the
third. Size balancing is kept as part of it because it is the same code.

Direction, to be confirmed by the spike and fixed in an ADR:

- **Control stays on ssh.** The handshake, staging preparation and the
  final validate-and-publish keep today's trusted ssh channel
  (`~/source/modelctl/src/modelctl/remote.py:346-360`, `:415`).
- **Data moves to a one-shot receiver on the fabric.** Over that ssh
  channel modelctl starts a receiver on the destination for this transfer
  only. The receiver binds the destination's fabric addresses, accepts
  writes only into this transfer's staging directory, requires a random
  per-transfer secret, and exits when the transfer ends or a hard timeout
  passes. The source sends N streams spread over the lanes, split by size.
- **First candidate: an rsync daemon.** It keeps the file-list and resume
  behaviour the push has today and needs no new package. An RDMA copy is
  the alternative if the spike shows rsync itself is the ceiling.
- **Integrity is checked after the transfer.** The destination already
  validates before it publishes (job output: "push: validating and
  publishing"), so data that arrives over an unauthenticated stream is
  still verified.
- **irori's part is small.** A modelctl release, a pin bump, and the hub
  asking for the fabric transport on pushes. The agent's existing rule for
  listeners (bind only an address verified to be on a fabric interface,
  `apps/agent/src/net-tests.ts:228-230`) is the precedent.

What is not known yet:

- How fast one rsync stream is without ssh on these nodes, and whether the
  NVMe write rate becomes the limit before the link does. Until that is
  measured there is no honest target number; "close to 200 Gb/s" should
  not be promised.
- Whether the validate step, which reads everything back, becomes the
  longest part of a push once the copy is fast.

Security trade, for the ADR: model data crosses the cables unencrypted.
The cables are point-to-point between Sparks, the listener exists only
during a transfer, and the secret stops another host on the subnet from
writing. The ADR must say whether that is acceptable for a switched fabric
too.

### ADR check

**D1 needs an ADR.** ADR-0021 decision 6 says a push without a direct link
"keeps `node.host`", and IRI-167 added the LAN retry. Fabric-only reverses
both and changes what the placement planner offers. Propose **ADR-0024**,
`Amends: ADR-0021` (decision 6), under the amend rule in
`docs/adr/README.md`. It is written and accepted as part of S1.

D2 keeps ADR-0014's single guarded re-push and D3 is a local UI and
validation change. Neither needs an ADR.

**D4 needs an ADR.** It adds a listener and an unencrypted data path, and
changes the modelctl integration boundary (ADR-0004). Propose **ADR-0025**,
written from the spike's numbers before any implementation.

### Implications

- **Schema, migration:** none.
- **Interfaces:** the placement response can now return `sync` or
  `unavailable` where it returned `push`; job view and job SSE frame add an
  optional remediation field; push dispatch can answer 409 with a
  fabric-route or `jobs` range message. Update `docs/API.md`.
- **Behaviour change to announce:** a node with no store mount and no
  cabled neighbour holding the model has no route until a neighbour gets
  the model. Today it gets a slow LAN push.
- **Throughput:** 8 streams doubles the ssh and rsync processes per push
  on both nodes and should roughly double the rate (see "Why a push does
  not reach the link speed"). Not measured with 8.
- **Authorization, data isolation:** unchanged. No new job kinds, no new
  key material paths. Removing the LAN retry removes one path that pinned
  registry-host keys.
- **Deploy-affecting:** hub and web for all three stories. The copy change
  in D2 needs an agent bundle; old agents keep working.
- **Rollback:** revert the PR. No stored state to clean up.
- **Tests:** core tests for the neighbour helper on a 4-ring, a switched
  subnet, a lane-down link and a missing topology; server tests for the
  dispatch refusal, the removed LAN retry
  (`apps/server/test/network-push-iri167.test.ts` changes), the placement
  route, the transfer waves, `_retryOf` and the stage re-key, and the
  `jobs` range; web tests for the prompt and the sheet following the
  re-push.

## Phased delivery plan

Four stories and a spike, no epic. S1 first: it is the one that costs
transfer time today. S2 and S3 are independent of it and of each other.
S4 can start at any time; S5 waits for S4.

### S1 (IRI-177 / IR-293, High): pushes are fabric-only and start from a cabled neighbour

Acceptance criteria:

- On a 4-node ring where DGX-3 and DGX-4 hold a model, placement offers
  DGX-1 a push via DGX-4 and DGX-2 a push via DGX-3.
- A holder whose link to the target has no lane up is not offered as a
  source.
- With no cabled holder, placement returns `sync` when the target can sync
  from the store, otherwise `unavailable` with a reason that names the
  neighbours to push to first.
- The hub refuses any push job whose destination has no fabric address
  from the source, from every entry point, and when the topology is
  unavailable.
- No push job is ever created with a registry (LAN) host; the `_lanHosts`
  retry is gone.
- Two nodes on a shared switched fabric subnet can push to each other on
  their fabric addresses.
- A setup transfer reaches a target two hops from the only holder through
  the node between them, when that node is also a target.
- With two cabled holders, the idle one is offered first.
- ADR-0024 (amends ADR-0021 decision 6) is accepted and indexed;
  `docs/API.md` and `docs/SPEC.md` describe the rule.

### S2 (IRI-178 / IR-294, Medium): a self-healed push is shown as one push

Acceptance criteria:

- A push that fails only on a provisionable preflight gap shows "WIRING",
  not FAILED, while the hub remediates.
- When the re-push is created the open sheet switches to it without user
  action, and the failed job's entry links to its successor.
- If remediation gives up (job failed, busy, timeout), the sheet shows
  FAILED with that reason.
- A setup transfer stage whose push is remediated continues on the re-push
  and settles with its result; later stages for that target are not
  skipped.
- A second preflight failure on the re-push shows FAILED (single-shot
  guard unchanged).
- New agent bundles print wording that does not ask for a manual retry.

### S3 (IRI-179 / IR-295, Medium): the push asks how many parallel jobs to run

Acceptance criteria:

- Push on the Models page opens a confirm with a "Parallel jobs" field,
  1 to 16, default 8, pre-filled with the last value used in this browser.
- The job is created with the chosen value and its sheet shows it.
- The confirm says percent progress is shown only with one job.
- The hub refuses a push whose `jobs` is not an integer from 1 to 16 and
  uses 8 when it is absent.
- Setup transfer pushes run with 8 and show no prompt.
- Cancelling the confirm creates no job.

### S4 (IRI-180 / IR-296, Medium, spike): measure the fabric data path and write ADR-0025

Acceptance criteria:

- Link rate, per-core CPU and disk write rate recorded on both nodes for
  today's push with 4, 8 and 16 streams.
- The same model copied by hand over an rsync daemon on the fabric with 1,
  4, 8 and 16 streams, with the same recordings, plus the time the
  validate step takes.
- The measured ceiling is named: link, CPU or disk.
- ADR-0025 proposed with those numbers: transport, listener lifetime and
  binding, secret handling, integrity check, switched-fabric position.

### S5 (IRI-181 / IR-297, Medium): pushes move data over the fabric transport

Blocked by S4 and ADR-0025; its scope follows the ADR. Expected criteria:

- modelctl pushes bulk data through the one-shot fabric receiver and
  splits streams by size; control and publish stay on ssh.
- The receiver refuses a connection without the transfer secret, writes
  nowhere outside the staging directory, and is gone after the transfer,
  a cancel, or the timeout.
- irori pins the new modelctl and uses the transport for every push; a
  node on an older modelctl still pushes over ssh on the fabric.
- A push of the reference model is measurably faster than the S4 ssh
  baseline, with the number recorded in the task file.

### Spike results (IRI-180 / IR-296, 2026-11-28)

Partial. The session had no shell on the nodes, so everything here comes
from the hub or from the workstation.

| Measurement | Where | Result |
|---|---|---|
| RDMA, 1 stream, 10 s | each of the four links, hub link test, 2026-11-27 | 109 Gb/s per lane |
| Plain TCP (iperf3), 4 streams, 10 s | DGX-3 ↔ DGX-2, one lane, hub link test `7a392178`, 2026-11-28 22:34 UTC | 100.05 Gb/s forward, 93.79 Gb/s reverse, 0 retransmits |
| Push over ssh, 4 streams, two lanes | DGX-4 → DGX-1, 475 GiB, job `183c7202` | 6.6 Gb/s with four streams running, 7.1 peak, about 1.7 Gb/s per stream |
| rsync daemon, 1 stream, no ssh | workstation loopback (Core i5-6500, 3 GB file) | 1140 MB/s, about 9 Gb/s |

What this settles:

- **The link is not the limit, and neither is TCP on these nodes.** Four
  plain TCP streams fill one lane: about 25 Gb/s per stream, against
  1.7 Gb/s per stream for a push.
- **The limit is on the hosts, in the ssh and rsync processes.** The step
  down of the link rate as streams finished already showed that the rate
  follows the stream count.

What is still open, and needs the nodes:

- **Per-core CPU during a push.** The hub keeps hourly CPU averages only
  (DGX-4 averaged 7.8 % and DGX-1 21 % over the hour of the push), which
  cannot show one saturated core.
- **The NVMe write ceiling.** The push wrote at up to about 825 MB/s; that
  is a floor, not the ceiling.
- **rsync without ssh on a Spark.** The workstation figure is a different
  CPU, on loopback, into the page cache. It shows the order of magnitude
  (several times the ssh figure per stream), not the fleet number.
- **4, 8 and 16 streams.** Only 4 was run. IR-295 makes the others a
  choice in the push prompt once deployed.

Decision recorded in ADR-0025 (Proposed): data off ssh to a one-shot rsync
daemon on the fabric, opt-in. Acceptance waits for the open measurements
or for the owner to accept without them.

### S6 (IRI-182, proposed, not created): a finished push marks the destination as holding the model

Found on 2026-11-28 after push `183c7202` (DGX-4 → DGX-1) succeeded at
21:22:55 UTC. At 21:24 `GET /api/v1/placement` still returned `push` for
DGX-1, and DGX-1's inventory report was the one read at 21:13, without the
model.

- On a succeeded push the hub records the model for the job's node, which
  is the **source** (`apps/server/src/jobs-service.ts:703-705`). The source
  already held it.
- The inventory reset after a settle also targets the source only
  (`apps/server/src/jobs-service.ts:731-741`).
- Nothing records or re-reads the destination. It shows "needs push" until
  its inventory is read again: the Refresh on the node page, or the daily
  sweep (`apps/server/src/inventory-service.ts:20-24`).

Acceptance criteria:

- After a push succeeds, placement shows the destination as `present`
  without a manual refresh.
- The destination's inventory report is refreshed or invalidated, so the
  node page lists the model.
- A failed or cancelled push records nothing for the destination.

## Risks and open questions

Decided by the owner on 2026-11-28:

- A `sync` from the NAS store is the only transfer that may use Ethernet.
  Every node-to-node push is fabric-only.
- "Jobs" is the number of parallel streams of one transfer.
- Default 8 streams. Setup transfers use 8 with no UI.

Still open, with proposed defaults:

| # | Question | Proposed default |
|---|---|---|
| Q1 | Does the Models page prompt also default to 8? | Yes, one default everywhere. |
| Q2 | Upper bound for the job count | 16, the same as downloads. |
| Q3 | Should the "WIRING" state survive a hub restart? | No. In-memory only; a restart during the 6 s window reads as FAILED. |
| Q4 | Ship the preflight copy and agent default changes in their own agent release? | No. They ride the next agent bundle. |

Risks:

- The topology is derived from agent snapshots. A node with a stale or
  missing snapshot looks uncabled, and under the new rule its pushes are
  refused instead of falling back to the LAN. The refusal message must name
  the missing link so the cause is visible on the Network card.
- A link whose lanes are all down blocks pushes on that pair until it
  recovers. That is the intended behaviour of the rule.
- Re-keying a transfer stage to a new job must hold the one-active-job
  rule; the remediator already retries on busy
  (`apps/server/src/push-remediation.ts:137-152`).

## Overlap findings

Jira search on 2026-11-28 (project IR, summaries matching push, fabric,
remediation, relay): no open tickets. Related closed work this builds on:

- IR-280 / IRI-167: pushes use fabric addresses, with a LAN fallback. S1
  removes the fallback and extends the topology to source choice.
- IR-112, IR-113, IR-114: push self-healing (ADR-0014). S2 fixes its
  presentation.
- IR-134: relay busy state. S1 changes which relay the busy check reads.
- IR-131: transfer tracking in the sheet and op bar. S2 extends it.
- IR-121: push job default of 4. S3 makes it a per-push choice and raises
  the default to 8.
- IR-28, IR-100: placement planner and push-first policy. S1 narrows
  "reachable holder" to "cabled holder".
