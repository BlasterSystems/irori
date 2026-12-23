# Irori — Product & Technical Specification

Version: 0.1 · Status: **Draft (M0)** · Owner: operator
Related: [PLAN.md](PLAN.md) · [adr/](adr/README.md) · [DEVELOPMENT_PROCESS.md](DEVELOPMENT_PROCESS.md)

A single-repository, Docker-first platform for **DGX Spark (GB10) homelabs**: one
server container (runs on any machine in the LAN — not necessarily a Spark), a
per-node **privileged agent**, and a NAS-backed model supply chain. Irori manages
Spark clusters focused on **inference**: live telemetry, model distribution
(NAS → head → workers over ConnectX-7), cluster serving from user-owned recipes,
benchmarks, and analytics.

Supersedes the four source projects it replaces: `sparkDash` (monitoring core),
`sparkControl` (command center, agent, serving), `modelctl` (model supply chain),
`sparkLimiter` (clock caps). Their feature set is narrowed, not ported 1:1.

---

## 1. Goals

1. **Manage DGX Sparks for inference** — the head node's serving state is the
   primary object of the UI: serving model, decode/prefill tok/s, queue
   running/waiting. Worker nodes report the essentials only: memory, CPU/GPU
   usage + temperature, total package power.
2. **One server, anywhere** — `docker compose up` on any LAN computer; no
   inbound ports on nodes; the agent connects out.
3. **NAS as the model source of truth** — search, download, delete models on the
   NAS; Sparks pull from the NAS, never from the internet when the model is
   already home. **Full compatibility with the `modelctl` store layout** — no NAS
   migration ever.
4. **One privileged agent per node** — root systemd service covering clocks,
   hardware info, model sync, inference monitoring, and serving supervision;
   no sudo prompts at runtime.
5. **Telemetry as a first-class citizen** — versioned snapshots, ring buffers,
   rollups, and an SSE stream are core architecture, not a feature bolt-on.
6. **BlasterSystems design system** — same visual language and app structure as
   `uptime-monitoring`: thread mark + product name + "BLASTERSYSTEMS"
   endorsement (shortened from the design system's "A BlasterSystems product"
   in round 9, IR-234, so the sidebar collapse chevron clears the lockup).

### Non-goals (v1)

- **No auth / user management** — homelab trust model; the only secrets are SSH
  credentials and agent tokens, encrypted at rest.
- **No ancillary integrations** — ComfyUI, Hermes Agent, Tailscale probing,
  VulnHunter, REA, Glance are dropped.
- **No inference gateway** (routing/fallbacks/auth) in v1; usage capture and
  env-gated OTLP trace/log **export** shipped instead (deferred — see §14).
- **No prompt showcase, alerts/notifications, Prometheus export, PWA** in v1.
- **No wall-meter power measurement** — estimates, clearly labeled.
- **No generated serve commands** — serving is user-owned recipes and scripts;
  `modelctl serve-command` output is surfaced for copy only.

---

## 2. Architecture overview

```
irori/                            (one repository — pnpm workspaces)
├── apps/
│   ├── server/        Express 5 + TS — REST /api/v1, SSE /api/v1/events,
│   │                  agent WS hub (/agent-ws), job runner, static SPA
│   ├── web/           Vue 3 + Vite SPA — BlasterSystems DS, served by server
│   └── agent/         Node agent — outbound WS to server; runs on Sparks + NAS
├── packages/
│   ├── core/          Shared contracts: snapshot shapes, config schemas, store layout
│   └── db/            Drizzle schema + migrations (PostgreSQL on the Proxmox pgsql server)
├── docker/            Dockerfile (server + agent roles), compose
└── docs/             SPEC, PLAN, ADRs, research briefs
```

```mermaid
flowchart LR
    subgraph server["irori server container (any LAN host)"]
        API["REST /api/v1"]
        SSE["SSE /api/v1/events"]
        HUB["Agent hub /agent-ws"]
        DB[("PostgreSQL (Proxmox pgsql)")]
    end
    subgraph spark["DGX Spark — head / workers"]
        AG1["irori-agent (root systemd service)"]
        ENG["LLM engines (vLLM · llama.cpp · …)"]
        RS["recipes + supervised scripts"]
        MC["modelctl (uv tool)"]
    end
    subgraph nas["NAS node"]
        AG2["irori-agent"]
        STORE[("modelctl store: manifests · models · active · staging · state · catalog · cards")]
    end
    AG1 -- "outbound WS (push snapshots, logs, jobs)" --> HUB
    AG2 -- "outbound WS" --> HUB
    HUB --> API
    API --> DB
    API --> SSE
    AG1 --> ENG
    AG1 --> RS
    AG1 --> MC
    AG2 --> STORE
    MC -- "sync-local (LAN)" --> STORE
    MC -- "push (CX7, head → worker)" --> AG1
```

- **One image, two roles** (same Dockerfile): `docker run irori server` /
  `irori agent`. The agent's primary install is **bare-metal**: an install
  script lays down the esbuild bundle + Node runtime + a **root systemd system
  unit** (`irori-agent.service`) — privileged by design so clock control, sysfs,
  and modelctl need no sudo gymnastics. Container agent is for testing.
- **Transports**: agent → server is an **outbound WebSocket** with token auth
  (survives NAT/tailnet; no inbound node ports); SSH is bootstrap + fallback
  only. Server → browser is **SSE**. Snapshot shapes are identical regardless of
  transport (`packages/core`).
- **modelctl stays the store engine** (Python, `uv tool`): the agent shells out
  to it (`list`, `path`, `download`, `queue`, `sync-local`, `push`, `delete`,
  `doctor`, `serve-command`) and streams output into jobs/telemetry. The store
  layout contract lives in `packages/core` so reads never require modelctl.

## 3. Nodes & fleet

- Node kinds: `spark` (head/worker/standalone roles), `gpu-host` (discrete NVIDIA
  GPU Linux box), `nas`. Registry is hot-editable (add/edit/remove, no restart).
- Node management UI (IRI-010): "Add node…" modal on the fleet page; the agent
  token is shown **exactly once** at create/rotate, alongside the agent env
  (`IRORI_SERVER_URL`, `IRORI_NODE_TOKEN`) and the `install-agent.sh` line.
  Edit / rotate / delete live on the node drill-down (delete is an armed
  two-click confirm). Rotation is **not** pushed live — `config-update`
  carries no token — so the env file is updated and `irori-agent` restarted;
  the old token fails at the agent's next hello. Saving agent-consumed
  fields (probe ports, role, NAS root, cache user) pushes a live
  `config-update` so the agent re-probes immediately instead of ghosting
  removed ports until the next reconnect (IRI-034).
- A **cluster** is a head plus its workers (recipe-declared via `NNODES` /
  `WORKER_IP`). UI grouping: cluster view is the default lens; per-node view is
  one click away.
- Node add: manual (host/IP + SSH credentials for bootstrap) → one-click agent
  install over SSH → agent takes over. mDNS/subnet auto-discovery is deferred.
- SSH credentials: AES-256-GCM at rest, never serialized to the API. Agent
  tokens: per-node, rotatable (connected agents get `config-update`).

## 4. Telemetry (first-class)

- **Collect** (in-agent): GPU via `nvidia-smi` (per-card usage, temp, power,
  VRAM, clocks, throttle reasons, processes), CPU (usage, temp, package power,
  per-core current/max clocks), memory, storage (capacity + per-device
  read/write rates from block-stat deltas), network (rates, link speed,
  operstate, addresses). GB10 unified-memory split and bandwidth
  (`nvidia-smi dmon -s B`, slower cadence) on Sparks; RAM vs VRAM separation on
  discrete hosts. Kernel error counters (journal Xid / OOM, 60 s cadence,
  deduped) surface as a warn chip. Clock endpoints (SPEC §13) read live clocks
  and apply SM caps via the agent verb.
- **Stream**: agent pushes snapshots on a server-configured cadence (default
  2 s) over the WS link; server keeps per-node ring buffers, broadcasts to SSE;
  browsers attach/detach without affecting collection. Poll loops run headless.
- **Store**: PostgreSQL (Proxmox pgsql server, `DATABASE_URL`) — raw snapshots
  ring (recent), minute buckets → hourly/daily rollups (Drizzle migrations),
  serving/bench/job event records. **Temperature minute buckets (min/avg/max
  per sensor) kept 7 d**, then hourly 90 d. Retention config, prune job.
  In-memory rings keep the live view while the DB is unreachable (ADR-0002).
- **Versioned contracts**: every snapshot carries `schemaVersion` +
  `agentVersion`; old agents and new servers negotiate via the hello handshake.
- **Health rules & findings (IRI-069, epic IR-200):** the server evaluates
  seeded rules over snapshot ingest (through the wrapped store) plus a 30 s
  sweep; findings are per node except the fleet-scoped gauges (hub disk via
  `HUB_DISK_PATH`, database availability — measured once per sweep, never per
  request). A failed gauge resolves to not-measurable and skips the rule.
  Open/clear transitions emit `health` SSE frames (transition pointers — the
  findings GET is the single source), journal rows, and one webhook POST per
  cooldown window per rule. Per-rule webhook URLs are set/cleared from the
  hub settings surface (encrypted at rest; the wire exposes only
  `hasWebhook`) — IR-241. The Postgres-backed rules, findings, webhook config
  and `/api/v1/metrics` require a reachable database; a full DB outage is
  reported store-independently by `GET /readyz`, the `hub-status` SSE frame,
  and the web shell's global degraded banner (IR-372/IR-373), while the
  `db_unavailable` rule remains for reachable-DB probe failures; webhook /
  Prometheus DB-outage reporting is decision-gated. The Overview keeps the
  `HealthBanner` for reachable-DB infra findings (hub disk naming its
  measured filesystem with a copyable runbook — `docs/DEPLOYMENT.md`; node
  disk rows with a deep link plus the "Clean up disk — est. +N GB" CTA,
  read-only: dispatch happens only inside the per-node cleanup drawer; a
  NAS-origin row — `NAS share <mount>` — carries no cleanup CTA, IR-242).
  While degraded the shell banner owns the database-unavailable message and
  the Overview hides a duplicate `db_unavailable` row.

### 4.1 Fleet network (IR-273, ADR-0021)

Scope: the **RoCE fabric between Sparks**. The NAS and the management LAN are
never drawn or measured.

- **Link facts.** Each snapshot interface carries MAC, MTU, driver, a
  `fabric | lan | virtual` kind, CIDRs, the bound RoCE port and complete
  IPv4 neighbours (fabric ports only), plus RDMA port byte rates — RoCE
  traffic bypasses `/proc/net/dev`. Static facts are read every 30 s.
- **Topology** is derived from the latest snapshots, never stored: lanes
  (netdev pairs) by neighbour MAC or shared point-to-point subnet, grouped
  into links per node pair; a subnet shared by more than two nodes is a
  switch. Warnings: MTU and speed mismatch, down lane, cluster worker without
  a fabric path to its head, offline node, registry host not on the fabric.
- **Overview Network card.** Ring diagram in cable order, live throughput
  (the larger of RDMA and kernel rates), latency from the agent prober
  (5 pings per peer every 10 s), last test and warnings (IR-286):
  - Each cable is two lanes, coloured by ring direction (clockwise
    `--flow-cw`, counter-clockwise `--flow-ccw`, ADR-0022). Each lane ends in
    an arrowhead, so direction never depends on colour. Direction is decided
    from the drawn geometry.
  - Particles move at a log scale of each direction's rate, from 1 Mb/s to
    400 Gb/s. Idle, stale (more than 2.5 × the hub's snapshot cadence or the
    Live interval), offline and down links never move.
  - Under reduced motion, the rate is shown by static lane width.
    Animation pauses when the tab is hidden or the card is off-screen.
  - No text sits on an edge. Rates are in pills inside the ring, and
    deviations (lane loss, MTU ≠, down) are badges. The shared format appears
    once in the subtitle.
  - A summary shows Health, Fabric total, Busiest direction and Worst RTT.
  - The link table names both directions. Its load bar uses the same log
    scale.
  - The layout follows the card's own width (container queries), never
    overflowing: side by side from 1280 px; table below the ring under 1280;
    the 24 h and Load columns dropped under 820; single column under 700;
    row cards under 600.
- **Live mode.** Opt-in 1 s / 500 ms / 250 ms rates over a shared 60 s lease
  (10-minute cap), SSE only.
- **Link tests** are on demand only: `net-tool-ensure` (apt `iperf3`, no
  params) on both ends → `net-test-server` (one-shot iperf3 listener bound to
  a verified fabric address, port 5201–5210, killed by its timeout) → client
  forward and reverse (10 s, 4 streams each) and a 100-ping burst. One test at
  a time; refused while an endpoint serves a setup or runs a transfer unless
  overridden; results persisted (`network_tests`, newest 50 per link) and
  labelled TCP. Kill switches: `testsEnabled`, `liveEnabled`,
  `probeIntervalS` in `/api/v1/settings/network`, next to the opt-in
  `pushTransport` (ADR-0025).
- **RDMA tests** (tool `rdma`): perftest `ib_write_bw` + `ib_send_lat` on the
  lane's RoCE v2 GID — the number NCCL sees — next to the TCP default.
- **Per-link history:** one row per link per minute (rates from 10 s
  samples, prober RTT/loss), 7 days, shown as a 24 h sparkline per link.
- **Pushes are fabric-only** (ADR-0024): the destination's fabric address on
  each up lane replaces the registry (LAN) host, and the hub refuses a push
  between nodes with no up fabric path instead of sending it over the LAN.
  A push starts from a cabled holder, nearest first; the NAS store sync is
  the only model transfer on Ethernet. Multi-hop paths are never used for
  one push; setup transfers chain pushes through their own targets.

## 5. Inference monitoring

- Per-node LLM ports with backend auto-detection: vLLM, llama.cpp, SGLang, EXL3,
  TensorFold, q27, LM Studio, Ollama, ds4-server.
- Live: decode/prefill tok/s (engine counters where published), queue
  running/waiting, KV-cache usage, TTFT/E2E/ITL p95 (from engine `/metrics`
  when available), loaded model id. Workers run **detection-only** probes
  (10 s cadence) so the cluster view shows what actually runs where.
  Port panels render configured ∪ detected-hot-added: a port removed from
  the config stops showing on the agent's next probe pass, and hot-added
  ports surface only when they answered — idle ghosts never linger (IRI-034).
- Head card (primary surface): serving model, decode + prefill rates, queue
  running (with a published capacity suffix, IR-350; waiting/gate/wait on the
  sub-line, IR-344), KV-cache usage (hidden when the engine publishes none,
  IR-345), TTFT p95/mean, a per-token latency tile (`ITL p95` or `TPOT mean`,
  IR-349), an in-flight `working` prefill state (IR-346), and per-metric
  tooltips (IR-347). The fleet-temperatures strip is removed; the page head's
  hottest summary and the node cards carry temperatures (IR-348). Worker card
  (compact): memory, CPU/GPU usage + temp, package power.

## 6. Model supply chain (NAS + modelctl)

- The NAS node runs the same agent; its `nasRoot` points at the modelctl store.
  **Store layout is modelctl's, unchanged** (§2 diagram) — no migration.
- **Models page** reads `catalog.json` (schema 3) with live-scan fallback, and
  joins **HF metadata** (repo, revision, quantization, companions, cards) so
  users can find models and create recipes without leaving the app.
- Operations (all as supervised jobs with live output, one active per node):
  - **modelctl provisioning**: agent checks `uv` + `modelctl --version`
    against the pinned minimum and installs/upgrades from the pinned GitHub
    release (`uv tool install --force`); the release wheel ships inside the
    agent bundle as the offline fallback. Runs before any model op on a node.
    **IR-105 convergence**: the pin is a hub setting (`modelctl_pin`, pushed
    via config-update — the node env stays as fallback); `modelctl-install`
    takes a cache `user` (runuser, ADR-0011) and **skips without installing**
    when the current version already satisfies the pin, so a stale env pin
    never downgrades a newer binary; after every succeeded models-inventory
    read the hub dispatches one install job per cache user whose reported
    version is below the pin (silent skip when the node is busy or the agent
    is offline). **IR-272 setup convergence**: the inventory always reports
    the node's model user — the configured cache user, else the agent user
    (the NAS root modelctl) — even before it has an HF cache or a binary.
    With no hub pin, a missing binary is still installed at the agent's
    default pin (`IRORI_MODELCTL_PIN`, 0.25.1); below-pin upgrades wait for
    a pin. The hub reads the inventory when an agent comes online and its
    node is not set up (no report, the cache user not reported, a missing or
    below-pin modelctl), when the cache user is set or changed (after the
    config-update), and after every successful `modelctl-install`.
    `modelctl-install` also creates the user's `~/.cache/huggingface/hub`.
    Serving nodes (not the NAS) get the idempotent `ensure-rsync` once per
    hub process (a failure retries after 6 h). A busy node keeps the step
    pending and retries it when a job on that node settles or within
    2 minutes; one auto-install per node and user per 30 minutes.
  - **Search/download** on the NAS: HF id/URL → manifest generation → staged
    resumable download → validate → atomic publish → activate. GGUF
    quantization selection; mmproj/MTP companions detected. Queue YAML built
    server-side from form rows (raw YAML never accepted). Adding a download
    **always queues** (IRI-014, ADR-0009): the server inserts a pending
    `download_queue` row and drains all pending entries as one `download-queue`
    batch on the **NAS-preferred store node** (`pickStoreNode`: NAS kind first,
    fallback to a node with the store mounted **only when its store view is
    write-safe**, ADR-0023) whenever it is idle; with no such node the
    entries wait; batch
    outcomes reconcile per entry, with retry reusing published objects.
  - **Delete**: dry-run plan → armed `--apply --yes`.
  - **sync-local** NAS → node HF cache (resumable rsync, ETag validation).
    Placement prefers a **push from a cabled online holder** when one exists —
    the CX7 fabric beats the SMB store hop (IR-100); sync-local is the
    fallback when no holder has an up fabric path to the node (ADR-0024: a
    push never uses the LAN), and staged transfers apply the same
    preference (the store node's own sync stays — local disk copy).
    IRI-173: a node must see the store's `active/` entries as **symlinks**
    to sync; an SMB mount shows them as directories. The inventory reports
    what each node sees, placement and staged transfers skip the NAS sync
    for a node that cannot see the link, and the agent checks the link
    before `sync-local` starts.
    Transfers run as the node's **cache user** when one is set on the node
    (IR-101 / ADR-0011: `runuser`, the user's modelctl, scrubbed env), so
    models and registration state land in that user's HF cache instead of the
    agent's (root). Push destinations are dialed as `user@host` from the
    destination's cache user; prerequisites: modelctl installed for the cache
    user and passwordless user-level ssh between sparks. Unset = the agent
    user (root).
  - **push** node → node over the CX7 fabric only (parallel rsync streams,
    `--host` per link, round-robin; refused without an up fabric path). The
    Models page asks for the stream count before each push (1–16, default 8,
    IRI-179); setup transfers use 8. Opt-in (`pushTransport: rsyncd`,
    ADR-0025): the bulk data leaves ssh for a one-shot rsync daemon
    on the destination's fabric addresses, unencrypted; control and the
    final validation stay on ssh. Head pulls once, fans out to workers.
  - **doctor / repair / catalog refresh** surfaced with two-click armed apply.
- **Node drill-down inventory** (IRI-028): the node detail page lists what the
  node actually holds — the modelctl store (active models + failed-delete
  leftovers) on the store node (`kind: nas`; nodes that merely mount the
  store show only their local caches, IRI-034), and every local HF-cache registration per
  user (modelctl local state is per user; a root agent lists each cache owner
  through `runuser`). Unregistered `models--*` dirs are listed as orphans,
  each classified agent-side from its on-disk layout (IR-133): `adoptable`
  (a snapshot farm exists) and `unknown` get a Register action that runs the
  modelctl 0.23 `register-local` job (IR-104,
  ADR-0012): the entry is verified against the active store object by hash —
  blob identity plus small-file content hashes — and registered with no
  transfer; any mismatch refuses and writes nothing. `resumable` (only modelctl's
  deterministic staging dir — a canceled/failed sync-local) gets a **Resume
  transfer** action re-dispatching `sync-local` for the same name + cache
  user: register-local structurally refuses a partial, while the deterministic
  staging dir plus `rsync --partial` continues the transfer without
  re-copying completed files. Reports from pre-classification agents carry no
  states and render Register-only.
  Rows carry size/repo/runtime and delete in place:
  `nas-delete-apply` for store models, `delete-local` for a local registration,
  `gc-objects` for a leftover. `nas-delete-apply` preflights every object and
  staging directory with a create+unlink probe after the read-only `--json`
  plan and **before** `--apply`, so a denied tree leaves the model active
  instead of orphaning its data (the NAS store can be a CIFS mount whose ACLs
  deny the agent's principal). `nas-delete-batch` runs the same per-model
  sequence for a whole list in one job (`{names: [string]}`, one output line
  per model plus a final summary; a failed model never stops the batch). The
  report is cached in `node_inventory` and invalidated by every model-mutating
  job settle.
- **Placement planning**: for model × node → `present / sync / push / unavailable`,
  offered as one-click remediations wherever a model is needed (serving
  start, setups). The dispatch target's one-active-job slot is visible before
  the click (IR-134): a push runs on its relay (`viaNodeIds[0]`), a sync/delete
  on the node itself — while that node holds a queued/running job the button
  renders disabled and the row names the blocking job (kind + model + percent,
  from the live job stream); the server's 409 names it too. Capacity math shown (`free X GB · needs Y GB` minus
  reserve); a failed check offers **"Clean up disk — est. +N GB"** from the
  agent's disk audit (§11.6).
- **Catalog UX contract**: the Models page is one searchable table — search
  (name/repo/quantization), filters (runtime, placement), sort (**recently
  added** default — via Irori-side `first_seen_at`, since `catalog.json`
  carries no timestamp — plus name, size), pagination 25/page. Row click
  opens a **detail drawer** (HF metadata, files, companions, per-node
  placement + remediations, serve-command copy, armed delete). Installed
  companions (IRI-155) come from the active object's `.modelctl.json`: the
  drawer shows a `projector` row (file, size) and a `draft` row (kind, file,
  size, effective `--spec-type`), and list rows show `+draft` / `+mmproj`
  chips in the Model cell. Models without companions, or whose agent has not
  reported them, show neither. When the agent could not read the metadata,
  the drawer and the list row show only an ⓘ marker labelled "Cannot read the
  model's companion info from the NAS" (keyboard-focusable), never an older
  value. The list has no Runtime column: runtime is in
  the filter chips and the drawer's header chip. Downloads are
  added from a **modal** that takes a pasted list (one HF repo per line)
  parsed into editable rows — bulk submissions land as ONE `download_queue`
  batch (IRI-015) — with a persistent **queue panel** on the page (per-entry
  status/remove/retry; succeeded entries auto-clear ~60 s after the batch
  settles — stale ones on load — while failed/canceled stay until removed or
  retried, and the batch strip shows only while entries are pending or
  running, IRI-026); store hygiene (doctor/gc) a **popover** off the
  status strip. No inline form walls. Multi-quant GGUF repos are
  first-class (IRI-016): rows carry optional `quantization` (modelctl
  substring selection) and `mtp` (explicit draft companion), and an
  **Expand quants** flow lists a repo's quantizations from the hub
  (`GET /api/v1/hf-quants`, grouped like modelctl) and expands the row into
  one entry per selected quant (`{repo tail}-{TAG}` names); unselected
  quantizations are never downloaded. Speculative drafts (IR-264, ADR-0020):
  MTP, DSpark, DFlash and DFlash2 drafts are companions, never quants. The
  Expand panel preselects the draft named by the repo's run instructions
  (README or an allow-listed docs page), else modelctl's default (single
  root draft, else the Q8_0 one), shows its kind and where it was detected,
  and sends `draftSpecType` only when the hint differs from the kind
  default.

## 7. Serving orchestration

- **Setup** = one serving configuration: model, nodes (single or cluster,
  ≤ 8 — most fleets are 1 head + 1 worker), and **one start/stop script pair
  on the head node** — the scripts orchestrate workers and define ports and
  engine config. Created through a **wizard**: type → model (NAS catalog
  search, or HF download chained) → script paths **validated on the head**
  (`test -x` at create time, re-checked at every start) → environment →
  placement plan with a per-node existence check → review and launch. Irori
  never edits the scripts. The wizard is a page (`#/serve/setup`), and no step
  of it scrolls at 1280×720 and above: long lists are paged, and a text too
  long for its line opens in full (IR-370).
- **Command arguments** (IRI-184): each script may take an ordered list of
  arguments, so one script can serve both commands (`service.sh start` /
  `service.sh stop`). The wizard splits the command text on whitespace, with
  single or double quotes keeping a word together; nothing else is special.
  The head runs the script directly with those words as separate arguments —
  no shell, so `$VAR`, `;` and `*` arrive as written. `test -x` checks the
  script path alone. A stop uses the arguments the run was started with.
  A name with a space is two words here, so a script path containing a space
  must be quoted (stored paths are quoted for you when a setup is reopened).
- **Optional env**: Irori exports `MODEL_NAME`, `PORT`, `EXTRA_ARGS`, and
  `MODEL_PATH` (`modelctl path --local`) for scripts that want them — scripts
  may define their own ports/config and ignore it. A **stop script is
  required** — armed stop is a core promise (fallback: kill the recorded
  process group).
- **Custom variables** (IR-370): a setup may also carry up to 32 of the
  operator's own variables, passed literally to the start script and to the
  stop script of the same run. Irori's own always win. Names that Irori sets,
  that steer the root launcher, or that look like secrets are refused: values
  are plain text. Scripts run on the head only, and a script that starts Docker
  must forward them (`-e NAME`). Rules: `docs/API.md`.
- **Bearer token** (IRI-185, ADR-0026): a setup may hold the token its
  engine's API requires. Irori presents it on its own calls only (health
  probe, benchmarks). It is write-only, encrypted at rest, not passed to the
  scripts, and it is not client authentication.
- **Health**: state = the node's LLM probe sees the engine (on its
  script-defined port) answering `/v1/models` with the model id;
  startup timeout surfaces "starting → healthy / failed" with the engine-log
  tail streamed into telemetry (ring buffer + persisted run log); detached
  drivers survive server restarts.
- **Placement in the wizard**: per-node present/sync/push/unavailable with
  capacity math (`free − needs − reserve`); missing models transfer in
  **staged progress** (HF→NAS download → NAS→head `sync-local` → head→worker
  `push` over CX7), each stage showing %, rate, ETA, cancel; busy-node
  warning; "pull from HF anyway" stays a ghost option; warnings never block.
- **UI scale**: setups render as **cards** (never an enterprise table), sorted
  running → failed → idle with a pagehead summary line, with a detail drawer:
  streamed engine log, per-node placement history, endpoints (direct),
  edit/duplicate/remove. A probe-derived **Running now** section lists every
  detected engine (node · port · model · backend · tok/s), managed-by link or
  "unmanaged" + **Adopt** (opens the wizard prefilled) — it reports probe
  truth only, so Serve and Overview never contradict each other. Chips split
  stopped into never-started / stopped / (probe-detected) serving, and failed
  renders warn with the reason visible (IR-152).

## 8. Benchmarks

Decode (multi-concurrency streaming tok/s; structured/prose/code/json tasks),
prefill (1k–300k context sweep, TTFT), quality (seeded GSM8K/MMLU-style suite,
temp 0, per-category scores, paired compare), tool-eval (agentic tool-use
trials). All run **via the agent** against live engines; results persisted with
history and comparison views. No VulnHunter/REA.

## 9. Analytics

One section, five lenses — **memory, decode, power, temps, tokens**
(generated / cache / prefill) — each groupable **by cluster and by individual
node**, with time ranges backed by rollups:

- Decode/prefill rates over time (per engine port, per node, per cluster).
- Tokens: generated / cached / prompt, minute + hourly + daily (ledger per
  model) — minute rows feed the Overview 30m/4h cost preview (IRI-025).
- **Cost (IRI-072):** `llm_requests` rows carry per-model price snapshots at
  ingest; the usage rollup engine stamps `usage_buckets.cost_minor` /
  `cost_currency` per (node, model, bucket) with per-model override precedence
  (exact match > longest glob prefix > global default; unpriced models stay
  NULL, never a fake zero). A resumable chunked backfill re-prices completed
  buckets after a price change (settings writes call `resetCostStamps`).
  Reads: `GET /api/v1/usage/cost?groupBy=model|client|setup|day|node` returns
  `{totalMinor, currency, rows}` consistent with the underlying buckets; the
  Overview token-cost preview and per-model tables read the same engine.
  Minor-unit integer math (no floats); each cost section stores its own currency (settings).
- **Token macro views (IRI-040/IR-118, inside the tokens lens):** fleet tiles
  (total = generated + input, generated, input, cache, cache hit % =
  cache / input), a By-cluster/node totals table folded from the series, and
  a whole-ledger per-model table with the same columns. Sourced purely from
  the M7 ledger (engine lifetime counters via the agent probes); the capture
  proxy is never involved. Same endpoint (`GET /api/v1/analytics/tokens`),
  additively extended with `fleet` and macro `models[]` columns.
- Power: estimated watts (GPU board + CPU model + base overhead, clamped to
  the GB10 envelope), explicit coverage fields; monthly archive; Wh/token.
  Labeled *estimated, not wall-metered*. Constants (NVIDIA DGX Spark
  documentation): GB10 SOC TDP 140 W (GPU+CPU), 100 W budget for other
  components, 240 W peak system power — the estimator clamps
  gpu + cpu package + base overhead (default 40 W) to the 240 W system
  envelope before integrating.
- Memory: unified-memory pressure (GB10) / RAM+VRAM (discrete), trends.
- Temperatures: fleet strip (latest GPU/CPU per node, hottest first, no
  color-only tiers — ◇ warn ≥ 70 °C, ▫ critical ≥ 90 °C, shapes carry the
  tier), per-node GPU (solid) / CPU pkg (dashed) charts with 70/90 °C guide
  lines, **cluster view = fleet-max aggregates** (thermals don't add; 8-node
  per-node lines would be soup), and throttle/crossing **event markers**
  joined from the event log + `clocks_throttle_reasons` (no rules engine).
  Minute buckets (min/avg/**max** — max preserves spikes) kept 7 d; 7d views
  decimate via min/max pairs, never plain averages.

## 10. Clock control (CPU & GPU underclocking)

- GPU: `nvidia-smi -lgc MAX` / `-rgc`; locked when applications clock ≠ default.
  Applied live via `POST /api/v1/nodes/:id/clock-cap` (IRI-068), which also
  stores the cap on the node; a persistent cap re-applies at boot via the
  `irori-gpu-clock-cap.service` oneshot (removed on clear; foreign units with
  the same name are refused).
- **Power (IRI-068, IR-351):** armed two-step `POST /nodes/:id/shutdown` and
  `POST /nodes/:id/reboot` (10 s grace, origin logged, audited before
  dispatch; reboot only for agents reporting the capability) and WoL
  `POST /nodes/:id/wake` (magic packet to the typed or agent-reported RJ45
  MAC, /24 directed + global broadcast).
- **Fleet power (IR-351, ADR-0030):** top-bar Power panel — fleet
  shutdown/restart (`/fleet/power/:action`) and a daily schedule that skips
  nodes with an inference request in the last 10 min and powers Sparks back
  on with their ACPI wake timer. Wake-on-LAN is API-only (`POST
  /nodes/:id/wol`, `/wake`); the panel shows none (IR-369), as a magic packet
  cannot wake a Spark from poweroff.
- CPU (IRI-124): per-policy `cpufreq` `scaling_max_freq` ceiling — **not**
  `max_perf` on GB10 (accepted but re-derived). A cap is a **ceiling, not an
  operating point**: each policy receives `min(cap, cpuinfo_max_freq)`
  clamped up to `cpuinfo_min_freq`, so a cap above a cluster's maximum leaves
  that cluster untouched. GB10 exposes one policy per CPU in two clusters
  (2,808 MHz efficiency cores, 3,900 MHz performance cores); the UI offers
  `1400 / 2000 / 2800 MHz` presets plus Clear, and Clear restores each
  policy's `cpuinfo_max_freq`. Every preset caps **both** clusters (2800 →
  2,800 MHz on the fast cores too) — a single ceiling per policy cannot cap
  one cluster only. Boot-time re-apply:
  `irori-cpu-clock-cap.service` → `/etc/irori/cpu-clock-cap.sh` (removed on
  clear, same marker/collision guard as the GPU unit).
- Executed by the **privileged agent directly** (it runs as root — no helper
  install, no sudoers dance). Desired state (`gpuClockCap*`, `cpuClockCap*`)
  is stored server-side.
- **Re-apply on node online (IR-189):** every authenticated agent hello
  triggers a re-assert — the hub reads the live clocks, compares each stored
  cap with the applied ceiling (`gpus[].smCapMHz`, `cpu.capMHz`), and
  re-applies only the sides that drifted, without touching persistence (the
  registry already holds the desired state and the boot oneshot is already
  installed or not per `*ClockCapPersistent`). This is what makes a cap
  survive a DGX OS component rewriting `scaling_max_freq` after boot.
- **Drift detection (IR-189):** the health sweep (30 s) evaluates a
  `clock_cap_drift` rule whose value is the number of consecutive sweeps that
  observed a mismatch; the seed threshold of 4 means "drifted for two
  minutes". Offline nodes and unreadable readings are not measurable and never
  breach — an all-null GPU `smCapMHz` read-back (GB10 cannot report
  application clocks) is unreadable, not drift.
- **Fleet-wide apply (IR-189):** `POST /api/v1/clock-cap` fans the same
  per-side contract out to every enabled spark node (NAS hosts are skipped)
  and returns per-node results — 200 all applied, 207 partial, 502 none. The
  Overview page carries the matching control.

## 11. Agent (per node)

Single daemon, all node functionality. Outbound WS + token; SSH fallback for
bootstrap and when the agent is off.

1. **Underclock CPU/GPU** (§10).
2. **Hardware information** — static inventory (GB10/SoC, memory, NICs incl.
   CX7 links, storage) + live collectors (§4).
3. **Sync models from NAS** — `sync-local` orchestration (§6).
4. **Sync models between DGXs** — `push` orchestration incl. CX7 multi-link
   fan-out (§6).
5. **Monitor realtime inference** — LLM port probing, engine metrics, serving
   supervision with log streaming (§5, §7).
6. **Disk hygiene** — nodes accumulate heavy clutter (docker build cache and
   old engine images, HF `.incomplete` blobs and unreferenced snapshots,
   non-resumable modelctl staging, compiler caches in
   `~/.cache/{vllm,torch,triton}` + `~/.nv`, pip/uv/apt caches, journal,
   stale `/tmp`, core dumps). The agent provides:
   - **Audit** (read-only job): per-category reclaimable report with a
     one-line safety rationale each; cached ~5 min; surfaced in the Disk
     hygiene drawer — not on the node card (IR-98: the card's DISK row shows
     the device disk — the fs backing `/`, mounted volumes ignored — and the
     bar trails the available space in the warn hue instead of a usage chip).
     IRI-047: `modelctl-staging` is store-scoped — every node with the store
     root mounted would otherwise list the store's staging in its own drawer
     and reclaimable total (bytes that never free node disk; the Disk-% chip
     is `df` of `/`). The server strips the category from audit reads of
     non-store nodes (`pickStoreNode`, by identity — no online filter), so
     store staging renders once, in the store node's drawer.
   - **Clean** (armed, per category, streamed job output — never one opaque
     button): docker build-cache/dangling-image/stopped-container prunes,
     old-image policy (keep last 2 per repo, exclude in-use), HF incomplete/
     unreferenced-blob cleanup, modelctl `cleanup-staging` (non-resumable
     only), compiler/pkg cache wipes, journal vacuum, apt clean + autoremove,
     `/tmp` > 7d, core dumps, old snap revisions.
   - **Protected set (enforced)**: modelctl active objects and registered
     HF-cache entries (`modelctl list --local`), images of running
     containers, files open by engines (`/proc` check), anything modified
     < 24 h outside caches, the NAS store.
   - **Prevent (opt-in)**: one-time docker `daemon.json` log rotation
     (`max-size 10m, max-file 3`); weekly scheduled pass over the
     always-safe set only (build cache, compiler/pkg caches, tmp, journal).
   - **Placement tie-in**: a failed capacity check offers
     "Clean up disk — est. +N GB" linking to the audit.
   - **UI contract**: per-node **Cleanup drawer** (Audit | History tabs,
     models/serve drawer chrome). Audit = an 8-category checklist — checkbox ·
     name + safety rationale · scaled bar · item count · size — with
     **safe categories pre-checked and needs-care rows opt-in** (diamond
     `care` chip; docker old images, HF cache, modelctl staging), zero rows
     disabled. IRI-047: the staging row carries a `NAS store` scope chip and
     a hint that a clean frees store-volume space; non-store nodes never see
     the row. IRI-028: each category also lists its
     concrete targets
     (`details`: old images, HF incomplete blobs vs unreferenced snapshots,
     staging entries, compiler dirs, journal/tmp/core dirs) with per-target
     bytes. Flow: **audit → typed node-name confirm → staged streamed run**
     (no dry-run plan CTA; the audit is the plan; a failing category flips to
     held/failed and the rest continue). Threshold chips:
     `chip--warn` ≥ 80 % usage, none under 80 %; completion lands in
     the drawer result, History (last 20 · 90 d; output kept 30 d), the fleet
     event log, and re-derives the chips. Prevention lives per-node at the
     drawer bottom (weekly safe-set `.pick` + one-time log-rotation state
     chip). Safety copy uses `--muted`, never `--faint`.

   - **Job activity** (IRI-028, reshaped by IR-102): job lifecycle lines
     (`started`/`finished` with duration) and the throttled `job-progress`
     output tail (≤1/s per job, deduped per line, node + kind context)
     stream into the Overview **Telemetry** feed — there is no separate
     Activity drawer. The feed caps at 120 lines; the hub seeds job context
     from `GET /api/v1/jobs` and follows SSE `job` frames (running on
     dispatch, terminal on settle). Progress lines are live-only — the
     server's recent-events ring excludes them, so a reload keeps lifecycle
     lines and the last known line, not the full tail.

Bootstrap: server UI generates an install one-liner (or SSH-pushes the bundle
using stored credentials): bundle + config (server URL, token) + root systemd
unit. Install completes only when the WS hello lands. Token rotation pushes
`config-update`; disconnected agents are re-bootstrapped. Agent version is
reported in every snapshot; upgrade = re-run install.

7. **Usage capture** (M8, ADR-0008) — opt-in per setup
   (`captureProxy`): the agent binds the setup's declared LAN port and
   forwards to a loopback engine port injected as `$PORT` (the start script
   must honor it; the wizard pre-fills a loopback-bind hint in `EXTRA_ARGS`).
   The proxy is a raw byte pipe with a passive capped tee: streaming is
   byte-identical, capture failures degrade to pass-through, and only
   OpenAI-compat inference requests are recorded (probes/`/metrics` are
   forwarded uncaptured). Matching accepts the endpoint with or without the
   `/v1/` prefix — clients whose baseUrl omits `/v1` are captured too; stored
   endpoints are canonicalized to the `/v1/` spelling (IRI-055). Per
   request: model, endpoint, status, finish
   reason, errors (+ normalized signature), duration/TTFT/decode tok/s,
   prompt/completion/cached/reasoning/total tokens, the TensorFold block
   verbatim, payload sizes, source address — no bodies (IR-51). Captured
   events land in a node-local SQLite WAL buffer (expendable, 90 d / capped)
   and sync to Postgres in ≤500-event batches with ack-driven deletion and
   UUID dedup (exactly-once). Raw retention 90 d, hourly/daily buckets 1 y,
   keyed on server ingest time.

## 12. Security model (homelab)

- No application auth, no user management. The server binds LAN; document the
  trust boundary. Remote access = the user's own Tailscale/reverse proxy.
- Secrets: SSH credentials + agent tokens AES-256-GCM (`ENCRYPTION_KEY`), never
  in API responses or logs.
- Agent link: per-node token; outbound-only connection; the agent executes
  server-supplied jobs (argv or shell mode, output ring, per-node single-active
  job limit) — it is root, so the server↔agent channel is the security
  boundary; tokens are rotatable and nodes are revocable.
- **Accountability (IRI-077):** every mutating hub route records a durable
  `audit_log` row (actor, action, target, redacted before/after) best-effort
  beside the response; the **Audit** view (`#/audit`) is the inspection
  surface, with per-entity deep links and the restart-surviving event journal.
  Redaction of secret-bearing keys is enforced at insert, not by caller
  discipline.
- **Durable logs (IRI-078):** every setup/engine/proxy, job, agent and hub
  line persists in the `logs` table (level, source, per-run `seq`) behind a
  bounded agent queue — an engine that dies keeps its log across an agent
  restart, queue overflow is counted (`truncated` chip, never silent), and
  the **Logs** view (`#/logs`) searches the fleet by level/scope/source/
  substring with live tail; Serve's Log button deep-links a setup's run and
  Audit rows link back to their target's logs.
- **Capture integrity (IRI-070):** a schema-invalid usage capture is
  quarantined verbatim in `rejected_usage` (reason = first zod issue) and
  counted on the usage overview — billing-grade data is never ack-dropped;
  a per-engine contract test fails CI when agent and hub schemas drift.
  W3C trace context from the capture proxy lands as indexed
  `trace_id`/`span_id` on `llm_requests`, joining rows to their OTEL spans.

## 13. API surface (v1)

| Area | Endpoints |
|---|---|
| Nodes | `GET/POST /api/v1/nodes`, `PATCH/DELETE /api/v1/nodes/:id`, `PUT /api/v1/nodes/order`, `POST /api/v1/nodes/:id/agent-update`, `POST /api/v1/nodes/:id/token/rotate`, `GET /install-agent.sh`, `GET /irori-agent.service`, `GET /agent/irori-agent.mjs` |
| Telemetry | `GET /api/v1/nodes/:id/snapshot`, `/:id/history?range=`, `GET /api/v1/events` (SSE), `GET /api/v1/events/recent?limit=` (feed history, IRI-013) |
| Inference | `GET /api/v1/nodes/:id/llm`, `PUT /:id/llm-ports`, `GET /api/v1/clusters/:id` |
| Models | `GET /api/v1/models?q=&sort=&page=`, `GET/POST /api/v1/downloads` + `DELETE /api/v1/downloads/:id` + `POST /api/v1/downloads/:id/retry` (queue, IRI-014), `GET /api/v1/nodes/:id/models` + `POST /api/v1/nodes/:id/models/refresh` (per-node inventory, IRI-028), `POST /api/v1/nodes/:id/jobs` (`nas-delete-apply`, `nas-delete-batch`, `delete-local`, `register-local`, `gc-objects`, `sync-local`, `push`), `GET /api/v1/placement?model=&node=` |
| Serving | `GET/POST /api/v1/setups`, `PATCH/DELETE /api/v1/setups/:id`, `POST /api/v1/setups/:id/start\|stop`, `GET /api/v1/setups/:id/log` (stream) |
| Jobs | `GET /api/v1/jobs?limit=` (recent, last output line), `GET /api/v1/jobs/:id`, `POST /api/v1/jobs/:id/cancel`; SSE `job` (running + terminal) and throttled `job-progress` frames |
| Cleanup | `GET /api/v1/nodes/:id/cleanup`, `PUT /api/v1/nodes/:id/hygiene`; agent-side `hygiene-audit` / `hygiene-clean` / `hygiene-prevent` jobs (the clean still accepts `dryRun`, the UI no longer plans first); `staging-tree-audit` / `quarantine-prune` for the hidden staging and quarantine trees (IRI-140) |
| Benchmarks | `POST /api/v1/bench/{decode,prefill,quality,tooleval}`, `GET /api/v1/bench/:type/runs` |
| Usage | `GET /api/v1/usage/{overview,requests,errors,agents,tools,models}?range=`, `GET /api/v1/usage/requests/:id` (M8, ADR-0008), `GET /api/v1/usage/chats` + `GET /api/v1/usage/chats/:id` (IR-53, ADR-0010), `GET/POST /api/v1/usage/clients` + `DELETE /api/v1/usage/clients/:id` (IR-55) |
| Audit & journal | `GET /api/v1/audit?range=&actor=&domain=&targetId=&q=&cursor=&limit=` (durable mutation record, IRI-077), `GET /api/v1/events/journal?range=&type=&nodeId=&limit=&cursor=` (restart-surviving SSE frames, IRI-077) |
| Logs | `GET /api/v1/logs?nodeId=&setupId=&runId=&jobId=&scope=&source=&level=&q=&range=&limit=&cursor=&after=` + `GET /api/v1/logs/summary` (durable structured record behind the rings, IRI-078) |
| Clocks | `GET /api/v1/nodes/:id/clocks`, `POST /api/v1/nodes/:id/clocks` |
| Power | `POST /api/v1/nodes/:id/shutdown` and `/reboot` (armed two-step), `POST /api/v1/nodes/:id/wake` (WoL), `PUT /api/v1/nodes/:id/clock-cap` (IRI-068) |
| Health & metrics | `GET /api/v1/health/{rules,findings,thresholds}`, `PUT /api/v1/health/rules/:id`, `GET/PUT /api/v1/settings/metrics`, `GET /api/v1/metrics` (Prometheus, IRI-069) |
| Efficiency | `GET /api/v1/analytics/efficiency?range=&groupBy=node\|model` (Wh/ktok read-time join, NAS excluded, IRI-073) |
| Meta | `GET /healthz` (liveness, always 200), `GET /readyz` (store-independent readiness 200/503, IR-372), `GET /api/v1/version`, `GET /api/v1/settings`, `PUT /api/v1/settings`, `GET/PUT /api/v1/settings/hf-token` (global HF token, ADR-0009), `GET/PUT /api/v1/settings/cadence-ms` (snapshot cadence, IR-87), `GET/PUT /api/v1/settings/energy-cost` + `/token-cost` (cost settings, IRI-025), `GET/PUT /api/v1/settings/modelctl-pin` (modelctl pin + auto-provisioning, IR-105), WS `/agent-ws` |

## 14. Deviations & deferred

- **Shipped (IRI-039, IR-116 + IR-117):** env-gated **OpenTelemetry export** —
  when `OTEL_EXPORTER_OTLP_ENDPOINT` is set, the capture proxy's agent emits
  one GenAI span per captured request (parented by the client's `traceparent`,
  which the proxy forwards verbatim — with vLLM's native OTLP exporter the
  client → proxy → engine chain renders as one trace), the hub creates
  request spans (`/healthz` skipped), and pino log records bridge to OTLP
  logs. The native pipeline (`llm_requests`, `token_ledger`, ADR-0006
  rollups) stays the source of truth; Irori stores no spans itself.
- **Shipped (M8):** usage **capture** only — the deferred "inference gateway"
  is rescoped per the IRI-009 research brief: an in-agent pass-through proxy
  records usage; no routing, fallbacks, or auth (no gateway features).
- **Shipped (usage phase 2, IR-51 epic / ADR-0010):** opt-in body retention
  (`Keep bodies` per flagged setup, content-addressed gzip parts, refcounted,
  16/4 MiB caps, parts die with their owning rows), chats reconstruction
  (`#/chats`: prefix-chained sessions, compaction markers, byte-exact images,
  tool blocks), tool attribution from the wire (per request sums exact,
  `unknown` fallback), client identity (issued keys fingerprinted sha256 at
  the proxy; `X-Irori-Project` / `X-Irori-Agent-Type` / `X-Irori-Client`
  headers; `X-Irori-Retry` lineage; source-IP fallback labels). Body bytes
  are served only by the chats endpoints; browsers receive metadata.
- **Deferred (not shipped):** gateway features proper (request routing,
  fallbacks), alert notifications, Prometheus export, PWA/mobile,
  health-findings rules engine, prompt showcase, auto-discovery of Sparks,
  recipe git-drift tracking (setups re-validate script existence at start
  instead).
  All are additive; the data model keeps event/history tables extensible.
- **Dropped:** ComfyUI/Hermes/Tailscale monitoring, VulnHunter, REA, Glance.
- **modelctl** remains a separate upstream project (Python); Irori requires it
  on model-ops nodes and pins a minimum version (install/upgrade job).
