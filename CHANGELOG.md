# Changelog

All notable changes to Irori are recorded here. Format follows
[Keep a Changelog](https://keepachangelog.com/); versions follow
[SemVer](https://semver.org/) (see `docs/RELEASING.md`).

## [Unreleased]

## [0.19.4] — 2026-12-23

### Changed

- **Bump `@opentelemetry/exporter-logs-otlp-http` from 0.301.2 to 0.302.0**.

## [0.19.3] — 2026-12-23

### Changed

- **Bump `@opentelemetry/resources` from 3.0.0 to 3.1.2**.

## [0.19.2] — 2026-12-23

### Changed

- **Bump prettier from 3.10.1 to 3.10.3** (devDependency).

## [0.19.1] — 2026-12-23

### Changed

- **Bump `@types/node` from 24.19.2 to 24.19.5** (devDependency).

## [0.19.0] — 2026-12-23

### Added

- **Store-independent readiness and degraded state** (IR-371, IR-372, IR-373):
  `GET /readyz` answers 200 only after boot wiring completes and PostgreSQL is
  reachable, and 503 with `phase`, `reason`, `attempt` and `retryInMs` while
  migrating/retrying or when `DATABASE_URL` is unset. `/healthz` stays
  liveness-only. A `hub-status` SSE transition updates clients on outage and
  recovery without polling.
- **Global degraded banner in the web shell** (IR-373): while the hub is not
  ready, every route shows one "Database unavailable" (or "No database
  configured") banner, the shell status says "Degraded · database unavailable"
  instead of "Live", store-backed pollers/fetches (Overview, Serve, Models,
  NodeDetail, nav counts, settings, etc.) pause, and views reload automatically
  when readiness returns.

### Changed

- **The dev CD health gate waits on `/readyz`** (IR-372) instead of the
  always-200 `/healthz`, logging the readiness body on failure and keeping the
  60 × 2 s budget and auto-rollback.
- **A DB outage after a healthy boot answers 503** `database unavailable`
  (IR-372) for connectivity-class Postgres failures; SQL/schema errors remain
  500.
- **Docs corrected** (IR-372): the Postgres-backed `db_unavailable` health
  rule cannot evaluate during a full DB outage; `/readyz`, `hub-status` and the
  web banner are the outage signals (webhook/Prometheus DB-outage reporting
  remains decision-gated).

### Fixed

- **The web no longer reports "Live" or floods 503s during a DB outage**
  (IR-373): SSE connectivity is separate from readiness, and the Overview hides
  a duplicate database-unavailable row while the global shell banner owns it.

## [0.18.5] — 2026-12-17

### Changed

- **Bump vue-tsc from 3.3.13 to 3.4.1** (devDependency).

## [0.18.4] — 2026-12-17

### Changed

- **Bump vue from 3.5.44 to 3.5.47**.

## [0.18.3] — 2026-12-17

### Changed

- **Bump `@opentelemetry/core` from 3.0.0 to 3.1.1**.

## [0.18.2] — 2026-12-17

### Changed

- **Bump prettier from 3.9.10 to 3.10.1** (devDependency).

## [0.18.1] — 2026-12-17

### Security

- **Bump undici to 7.30.3** to address six upstream advisories (CVE-2026-116592 high; CVE-2026-120474, CVE-2026-116630, CVE-2026-120415, CVE-2026-120222, CVE-2026-120423 medium).

## [0.18.0] — 2026-12-17

### Added

- **Custom environment variables on serve setups** (IR-370): up to 32 name/value
  pairs per setup, passed literally to its start and stop scripts
  (`env.custom` in the API, the Environment step in the UI). Names that Irori
  sets itself, that steer the root launcher, or that look like secrets are
  refused with the reason. Works with current agents; only the hub and web
  change.

### Changed

- **The setup wizard is a full page** (IR-370) at `#/serve/setup`, with an
  Environment step. No step scrolls at 1280×720 and above: models, workers,
  variables and transfers are paged. Back and the menu leave it.
- **A refused setup save says why** (IR-370): the error names the reasons
  instead of only "invalid request".

### Fixed

- **"Clean up" on the placement step opens the cleanup drawer** (IR-370). The
  button did nothing: the drawer was never registered on the Serve page.

## [0.17.1] — 2026-12-15

### Security

- **Bump Vite to 7.3.8** to address CVE-2026-140097 (dev-server remote code execution when the Vite dev server is exposed to the network).

## [0.17.0] — 2026-12-03

### Added

- **Overview hero: one per-token latency tile** (IR-349). The card already
  rendered ITL p95 for engines that publish a histogram (vLLM, q27); dsgb10's
  summary-only TPOT mean sat unused in `engineMeta`. The tile now prefers the
  p95 and falls back to `TPOT mean` — the label always names the statistic,
  and the tile hides when the engine publishes neither. An engine that
  publishes only the TPOT summary now counts as metrics-reporting.
- **Queue capacity suffix** (IR-350): when the engine publishes a concurrency
  ceiling (SGLang `max_running_requests`, Q27 slots), the queue value reads
  `3 / 8` and the sub-label names the free slots. No capacity is never
  invented — the value stays the bare running count.
- **Operator tooltips on every hero metric** (IR-347): decode, prefill,
  queue, KV cache, TTFT and TPOT/ITL each carry an info affordance whose copy
  explains the semantics (p95 vs mean, the gate, the wait). The trigger is
  keyboard-focusable, its copy is exposed to assistive tech, and right-column
  boxes open leftwards so they never cross a phone viewport.

### Changed

- **Hero numbers carry their units; windows are one compact token** (IR-343).
  The peak sub-label reads `peak 260 tok/s · 30m` instead of the unitless
  `peak 30 m 260`; chart legends, coverage labels and the source line use the
  same `30m`/`1h` tokens (IR-341's coverage label included).
- **The queue tile is self-describing** (IR-344). The value is a single
  running count; waiting, the gate and the wait mean ride the sub-label and
  only appear when they are non-zero — `3 · 0` and the `running · waiting`
  word salad are gone. A null queue hides the tile.
- **Null KV-cache tiles are gone** (IR-345): the tile renders only when the
  engine publishes `kv_cache_usage_perc`, and the stat grid reflows to the
  visible tile count (3- and 5-tile heroes get their own tracks).
- **A busy prefill without a rate says `working`** (IR-346): when the source
  reports in-flight work and no prefill rate is published, the tile shows
  `working` in the design system's live/warn colour instead of `—`. `0 tok/s`
  stays a value, and a stale source still shows OFFLINE.
- **The phone-only Fleet temperatures strip is removed** (IR-348). The page
  head's hottest summary and the node cards' own GPU/CPU readings already
  carry the same data; the strip was a duplicate card above the fold.

## [0.16.0] — 2026-12-03

### Added

- **Settings is a page** (IR-362, IR-363–IR-367). The topbar gear opens
  `#/settings` with a section rail — Hub access, Snapshot cadence, Timezone,
  Costs, Alert webhooks — and deep links (`#/settings/costs`,
  `#/settings/webhooks`). The page uses the app's normal scroll; the clipped
  modal is gone. The old Usage "Configure pricing" links now land on the
  settings page instead of falling back to Overview.
- **Alert webhook rows scale** (IR-365). Rules render as two-line rows with
  one editor open at a time, a two-step Clear (the URL is never echoed back),
  and a "Show all" disclosure beyond eight rules.

### Changed

- **Cost currencies are independent** (IR-366). Energy and token cost each
  save their own currency; changing one section no longer relabels the other.

## [0.15.1] — 2026-12-03

### Changed

- **The Power panel no longer shows Wake-on-LAN** (IR-369). A magic packet
  cannot wake a DGX Spark from poweroff (IR-352), so the per-Spark
  Wake-on-LAN rows, **Enable** / **Enable on all** and the not-wake-ready
  badge on the Power button are gone. The panel keeps **Shut down all**,
  **Restart all** and the daily schedule, which powers Sparks on with their
  ACPI wake timer. Nodes left out of fleet actions (the hub's own machine,
  unresolved host names) are now listed in the schedule section. The
  Wake-on-LAN API routes and agent reporting are unchanged.

## [0.15.0] — 2026-12-02

### Added

- **Nodes report their RJ45 port's Wake-on-LAN state** (IR-353). The agent
  reads the wired port with ethtool every five minutes and sends the port,
  MAC, supported and current modes, and whether the setting survives a
  reboot (NetworkManager `wake-on-lan` includes `magic`, or Irori's udev
  rule is installed). A node without ethtool or a wired port reports
  unknown, never disabled. The hub keeps the reported MAC across restarts,
  and **Wake** uses it when the node has no typed MAC, which now acts only
  as an override.
- **Restart a node** (IR-355): `POST /api/v1/nodes/:id/reboot`, armed in two
  steps like the shutdown, with its own tokens. The agent acks, then runs
  `systemctl reboot` after a 10 s grace. It is a new `node-reboot` frame: an
  agent that does not report the `reboot` capability is refused with
  `409 too-old` and is never sent a shutdown in its place.
- **Enable Wake-on-LAN from the hub** (IR-354): `POST /api/v1/nodes/:id/wol`
  has the agent run `ethtool -s <port> wol g` and keep it across reboots,
  through NetworkManager when it manages the port, otherwise with an Irori
  udev rule. The response carries the port's state read back afterwards.
  Agents without the `wolSet` capability get `409 too-old`.
- **Shut down or restart every Spark at once** (IR-356):
  `POST /api/v1/fleet/power/shutdown|reboot`, armed in two steps. Arming
  returns the exact node list and the token covers only those nodes. The
  node the hub runs on is left out. Each node gets its own result
  (`scheduled`, `offline`, `too-old`, `failed`) and its own audit row.
- **Hub timezone setting** (IR-359): Hub settings gains a Timezone field
  (IANA name, `UTC` by default; `GET`/`PUT /api/v1/settings/timezone`). The
  daily power schedule reads its times in this zone.
- **Power in the top bar** (IR-357), left of Transfers. The panel lists
  every Spark's RJ45 Wake-on-LAN state (ready, off, lost on reboot, not
  supported, unknown) with **Enable** per node and **Enable on all**, and
  offers **Shut down all** and **Restart all**. Each fleet action shows the
  exact nodes first, warns about nodes that are serving or running a job,
  offline or too old, then reports a result per node. A badge counts online
  Sparks that are not wake-ready. `GET /api/v1/fleet/power` backs the panel.
- **Daily power schedule** (IR-360, ADR-0030). The Power panel sets a daily
  shutdown and power-on time (hub timezone) and the Sparks it covers; it is
  off by default. A node that served an inference request in the last 10
  minutes is left up and retried every 5 minutes for two hours. The node
  the hub runs on is never included. Power-on uses the Spark's ACPI wake
  timer, armed by the agent just before the shutdown: Wake-on-LAN does not
  wake a DGX Spark from poweroff (IR-352). A cluster worker counts as busy
  while its head serves; set `IRORI_HUB_NODES` when the hub runs in a
  container on a Spark so the schedule and fleet actions never power off
  the hub's own machine. The agent powers off only once
  the timer is armed. Each decision appears in the event feed; the panel
  shows the next run and the last run's result per node.
- **Models come back after a power cycle** (IR-361). The setups that were
  serving before a scheduled shutdown or a **Restart all** are started again
  once every node they span is back online (cluster setups wait for their
  workers). A manual **Shut down all** restores nothing, and a record older
  than 24 h is dropped so a node switched on days later does not start
  serving by itself. Each restart, or its failure, appears in the event feed.

## [0.14.1] — 2026-12-02

### Fixed

- **The Overview hero's 30 m chart names the ring's actual coverage**
  (IR-341). A hub that just started holds less than 30 m of 2 s probe ring,
  but the legend, source line, aria-label and decode peak sub-label still
  claimed `last 30 m` — the x labels showed `15:49:48 → 15:55:20` under a
  `tok/s · last 30 m` footer. The labels now read `last N m` (e.g.
  `last 6 m`) whenever the ring is younger than the window; a fully covered
  ring keeps the `last 30 m` labels. Chart geometry, data source and x
  labels are unchanged.

## [0.14.0] — 2026-12-02

### Changed

- **The Overview hero chart scales decode and prefill independently on every
  tier** (IR-340; reverses IR-331's shared ring-tier scale). With
  fast-prefill models the 30 m chart's decode line was invisible — a 40
  tok/s peak against 65.6k prefill spikes fills ~0.06 % of the plot height.
  Each series now fills its own 0-floored domain (the IR-110 policy the
  bucket tiers already used), so both stay legible whatever their relative
  rates. The 30 m tier no longer renders a y tick column (per-series charts
  have no chart-level axis); exact values remain on the tiles, the peak
  sub-label and the hover tooltip.

## [0.13.1] — 2026-12-02

### Fixed

- **An engine Irori launched is always its setup's** (IR-339; ADR-0028 §4).
  When the agent reports that the engine on a setup's port was launched by
  Irori for that setup, the setup is running and healthy whatever the model
  ids say — on the start script's exit, driver-truth polls, health ticks and
  Start (which now adopts it instead of refusing). A setup whose declared
  model differs from the served one was silently set to `stopped` and its
  engine shown as "unmanaged" on the Overview; it now carries the note
  `serving <id>; this setup declares <id>` on its card, and the Overview
  shows the engine under the setup. Unknown provenance (older agents) and
  external engines are unchanged.

## [0.13.0] — 2026-12-02

### Added

- **Atlas engine metrics** (IR-338). An engine whose `/v1/models` reports
  `owned_by` `atlas-*` (or, behind a token, whose `/metrics` carries the
  `atlas_*` family) is probed as the new `atlas` backend instead of the
  generic OpenAI-compatible fallback. The Overview hero reads engine decode
  (`atlas_decoded_tokens_total`), prefill excluding prefix-cache reuse,
  running requests, TTFT p95 from the engine histogram and TTFT mean, plus
  the token ledger and `engineMeta` extras (context length, prefix-cache hit
  rate, spec-decode acceptance). KV-pool usage, the waiting queue, E2E and
  ITL are not published and stay `—`. **Breaking (hub–agent wire, 0.x
  MINOR):** an older hub rejects an `llm` frame naming the new backend, so
  deploy the hub before the agents, and roll agents back together with the
  hub (an older web fails to read stored snapshots that name `atlas`).

## [0.12.1] — 2026-11-30

### Changed

- **Repository hygiene for the public release** (PR #175): private working
  notes (`tasks/`, `docs/research/`, `docs/branches/`, `mockups/`) are no
  longer tracked, identifying infrastructure details in docs, deploy files
  and test fixtures are replaced with placeholders, and a tracked `.pyc`
  that embedded a local path is removed. No shipped behaviour changes.

## [0.12.0] — 2026-11-30

### Changed

- **The Overview hero chart follows the menu range** (IR-335; revises ADR-0029
  in place). An engine-reporting hero is no longer pinned to the last 60 s:
  30m renders the 2 s probe ring over the last half hour (`GET
  /api/v1/nodes/:id/llm/recent` now accepts `windowSec` up to 1800), 1h/4h
  render probe minute buckets and 24h/week/month probe hour buckets, and a
  metrics-less engine keeps the captured fallback at every range. Every tier
  names its source and window (`tok/s · last 30 m · engine · 2 s samples`,
  `… · captured`); the Decode/Prefill/Queue/KV/TTFT tiles stay 2 s live
  values.

## [0.11.0] — 2026-11-30

### Added

- **Live DS4.1 engine metrics and a 60 s Overview chart** (IR-330: IR-331–IR-334).
  The deployed pico-dgx-ds4 fork publishes a 13-series `tensorfold:` `/metrics`
  endpoint; the probe reads decode, prefill, gate queue, token counters, mean
  TTFT, TPOT and in-flight context at the 2 s cadence. The hero chart is a
  labelled 60 s now series from the hub ring, with a shared tok/s scale and
  source line. KV-pool usage, slots and p95 are not published by the engine
  and stay `—`; the captured/live fallback remains for metrics-less engines.

## [0.10.0] — 2026-11-30

### Added

- **Live engine metrics for metrics-less engines** (IR-322: IR-323–IR-329;
  ADR-0029). The source hierarchy is engine metrics → capture-proxy live
  block → captured history, one source per hero tile with the source and
  window named.
  - `GET /api/v1/usage/live`: true p50/p95 over raw captured requests for
    10–3600 s windows, with per-stream and aggregate decode (IR-323).
  - The Overview hero refreshes captured values every 5 s and on usage
    events (IR-324); the Decode primary is the endpoint's aggregate rate and
    the sub-labels carry the per-stream mean, observed in-flight count and
    window (IR-327). The hero chart falls back to the captured series.
  - The capture proxy computes per-port live stats (in-flight, rolling 60 s
    decode/TTFT, uncontended prefill estimate) and ships them on a new
    ephemeral `llm-live` SSE frame — never stored or rolled up (IR-325/326).
  - `dsgb10` (the pico-dgx-ds4 front-end) is recognised as its own backend
    with its `/health` ring-lent state (IR-328), plus an ADR-0029 `/metrics`
    contract the probe reads once the engine ships it (IR-329).

## [0.9.0] — 2026-11-29

### Added

- **The Overview shows captured request metrics for an engine that publishes
  none** (IR-321). A serving engine with no metrics endpoint gets Decode and
  TTFT p95 from the capture proxy's requests over the last hour, labelled
  "captured". Token stats falls back to captured totals while the token
  ledger has no tokens in range, and its chip names the source and window.
  Engines with metrics are unchanged; the two sources are never mixed.

### Fixed

- **The Overview chip follows the setup's status** (IR-320). It read
  STARTING whenever decode speed was empty, so an engine without metrics
  showed STARTING for as long as it served. It now shows while the setup
  starts or its engine is not yet detected. A metrics-less engine says
  "no engine metrics" and is labelled "openai-compatible" instead of "vllm".

## [0.8.0] — 2026-11-29

Hub and agent versions now follow SemVer on every shipped change (see
`docs/RELEASING.md`, versioning rule). 0.8.0 collects everything deployed
since 0.7.0, which kept reporting 0.7.0.

### Added

- **Engine provenance: did Irori start it?** (IR-307: IR-308 / IRI-189,
  IR-309 / IRI-190, IR-310 / IRI-191; ADR-0028).
  - The agent reports who listens on each probed port, read from procfs:
    `origin` is `irori` (with the setup), `external` or `unknown`.
  - A token-protected engine's model is read locally from its command line.
    Only the model id leaves the node.
  - The hub and the Serve page decide ownership by provenance first. An
    engine started outside Irori is never taken over silently: the new
    **Adopt** action (`POST /api/v1/setups/:id/adopt`) takes it over, and
    Start points there. Running engines show "started outside Irori".
  - At rollout, setups already healthy on an engine older than the new agent
    are adopted once, automatically.
- **Setup port ownership follows the served model** (IR-303: IR-304 /
  IRI-186, IR-305 / IRI-187, IR-306 / IRI-188; ADR-0027).
  - Saving a setup never checks the port; only Start does.
  - The engine on a port belongs to the setup that declares its model, and a
    setup whose own process is gone never reads running on someone else's
    engine.
  - The agent no longer reports a previous engine's model for the next
    engine on the port.
  - A stopped setup's token may be lent to an unreadable engine on its own
    port (ADR-0026 §5, revised).

- **New nodes and new model cache users are set up automatically** (IR-272 /
  IRI-158). The inventory always reports the node's model user (the
  configured cache user, else the agent user, i.e. the NAS root modelctl),
  even before it has an HF cache or a modelctl binary. The hub reads the
  inventory when an agent comes online and its node isn't set up, and when
  the cache user is set or changed. The existing auto-install then provisions
  `uv` and modelctl. `modelctl-install` also creates the user's
  `~/.cache/huggingface/hub`, and serving nodes get `ensure-rsync` up front.
  A busy node is retried when its job settles or within 2 minutes. With no
  hub pin, missing binaries are installed at the agent default, which rises
  from 0.23.0 to **0.24.0**.

- **Installed draft and mmproj companions on the Models page** (IR-269 /
  IRI-155, follow-up to IR-264). The agent reads each active model's
  `.modelctl.json` when it reports the store catalog (store-confined,
  no-follow, 1 MiB cap, 2 s per read, 8 in flight, a 10 s budget per catalog) and sends an optional
  `companions` field. The hub merges it into `model_meta.meta` (no
  migration), and a frame without it keeps the stored value. `GET
  /api/v1/models` rows expose `companions`. The detail drawer shows
  `projector` and `draft` rows (kind, file, size, effective `--spec-type`),
  and list rows show `+draft` / `+mmproj` chips. When the metadata can't be
  read, both show an ⓘ marker ("Cannot read the model's companion info from
  the NAS") in place of any earlier value. Rows appear once a node's agent
  runs this bundle.

- **Speculative draft companions for GGUF repos** (IR-264 / IRI-150,
  ADR-0020). IR-266 / IRI-152: the hub's quant listing recognises DSpark,
  DFlash and DFlash2 drafts as well as MTP (prefix or directory), never lists
  drafts or `*imatrix*` files as quants, defaults to the single root Q8_0
  draft when a repo has several, and reports each draft's `kind`. Downloads
  carry an optional `draftSpecType` end to end (API → `download_queue`
  migration 0029 → agent queue YAML `draft_spec_type`, emitted only when
  set). Needs modelctl ≥ 0.25.0 (IR-265) for DSpark/DFlash selection and the
  queue field. IR-267 / IRI-153: `/api/v1/hf-quants` adds `hints` parsed from
  `llama-server` snippets in the repo README or up to 3 allow-listed doc
  pages (`IRORI_HF_DOC_HOSTS`). For example, Inkling-2-Mini's draft and
  `draft-dspark` come from unsloth.ai/docs. Hints only name files in the
  repo's listing. IR-268 / IRI-154: the download modal's Expand panel
  preselects the hinted draft (else modelctl's default), labels each
  candidate with its kind (MTP / DSpark / DFlash), shows where the choice
  came from and the `--spec-type` it will serve with, notes when the model
  card's projector differs from modelctl's pick, and sends `draftSpecType`
  only when the hint differs from the kind default.
- **Public-release preparation** (no IRI — owner request): completed the OSS
  surface for making the repo public under Apache-2.0 — `NOTICE`,
  `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md` (Contributor Covenant),
  `SECURITY.md` (private vulnerability reporting), bug/feature issue
  templates + config, a PR template, and `dependabot.yml` (npm only;
  `github-actions` deliberately omitted — Dependabot PRs would edit
  manifest-owned `docs-check.yml` and fail `.agentic/bin/validate`). Every
  workspace `package.json` gained `license` + `repository` metadata. The 129
  stale `coverage/` build artifacts (tracked before `coverage/` was
  gitignored, carrying absolute local paths) are out of git and disk —
  `.gitignore` now actually holds. All git history was rewritten with
  `git filter-repo` to remove internal hostnames, LAN addresses, and the LAN
  username (genericized to `.lan` hostnames, documentation-range addresses,
  and the `operator` user); public GitHub handles in attribution links are
  preserved, as is the full diff between consecutive milestones.

- **Transfers dock: Clear history** (IR-262): the dock's Earlier list is the
  hub's settled-jobs feed and could only grow — no route, UI, or retention
  existed for it (rows left only via the node-deletion cascade). A
  `DELETE /api/v1/jobs` clears every settled job row (queued/running rows and
  the one-active slot untouched; job output cascades,
  download_queue/cleanup_runs references go NULL), the dock footer carries a
  one-click Clear history that re-seeds afterwards, and the clear is audited.

- **Agent bundle generation is visible per node** (IR-260): a node can run a
  pre-fix bundle generation while reporting the current semver (this masked
  the IR-251 install catch-22 on dgx3). The agent hello now self-reports the
  sha256 of its own bundle file; the hub diffs it against the artifact it
  serves and every node payload carries `bundle: current | behind (running …,
  expected …) | unknown` — the node page's identity meta line renders it, and
  pre-IR-260 agents (and dev runs from sources) show "unknown", never a
  verdict. Nodes table gains a nullable `bundle_sha256` (migration 0028).

- **Alarm webhooks, NAS-origin labeling and MiaAI-Lab recipes** (epic
  IR-237): per-rule alarm webhooks are configurable from the hub settings
  surface (set/clear via the existing `PUT /api/v1/health/rules/:id`;
  stored encrypted, `hasWebhook` chip only) — IR-241. `disk_pct` findings
  whose max mount is a remote filesystem carry ` (NAS share <mount>)` and
  the banner drops the node-local cleanup CTA for them — IR-242. Six
  verified MiaAI-Lab DGX Spark recipe repos joined the catalog as
  `miaai-script` entries (raw start/stop staged from the pinned commit at
  install, sha256-verified, never vendored; AGPL repos marked copyleft)
  with per-repo commit watchers in the community feed — IR-246.

- **Round-8 shell controls + Overview token stats** (epic IR-224): the
  range control and the Add node CTA live in the sidebar menu (hamburger
  ≤900; the collapsed 68px icon rail shows an Add node icon plus a
  JS-positioned range popover) with vendored lucide-style nav icons — no
  CDN; the topbar gains an inference-server performance chip (live decode
  plus fleet watts) on every route except the Overview, whose serving
  heroes carry the same data. The range is one persisted store
  (`irori.range`, default 24h) driving the serving heroes and the new
  Token stats card, while the power card is pinned to the 24h window and
  Fleet now plus the per-node barrows read live snapshots (minute-fresh at
  every range). The Token stats card sits directly below the NAS card —
  eight tiles, per-stat deltas from one prev-window fetch, all-nodes fleet
  scope, the NAS token block folded away. The cleanup drawer never scrolls
  as a panel (fixed head, scrolling body, always-visible typed-confirm
  foot, collapsed staging/quarantine section), and the ≤720 drawer
  visibility gate is gone (five drawers were statically invisible on
  phones).

- **BlasterSystems DS v1.1 across the web UI** (ADR-0018, epic IR-214):
  oklch tokens verbatim (dark paper `#0e1217`), a 232px paper-2 sidebar
  shell with topbar chrome and a 900px hamburger menu (IR-217), ink action
  buttons with one filled per visible surface, destructive actions as
  thread-ink text links, underline form fields, a labeled chart idiom
  (44px y column, hairline grid, mono uppercase x labels, legend
  swatches), the v1.1 media tiers alongside the data-tier machinery, and
  Irori-owned force-dark log/table/tip treatments. The Overview, Serve and
  Models screens plus every remaining route render the v1.1 skin; the
  IR-197 footer is superseded (version/watts live in the sidebar foot and
  the refresh-note, the deploy tag keeps its hamburger-menu home).

- **Serving survives agent death** (ADR-0017, IRI-144): setups now spawn
  inside a `iroori-setup-<slug>` systemd transient scope — the engine's
  cgroup leaves the agent unit, so an agent restart, crash loop, or
  self-update never kills a running engine. The scope unit name is
  persisted in the driver record; `stop()` prefers
  `systemctl stop <unit>` after the stop script; boot adopts a still-active
  scope even when the recorded process group is gone (daemonizing
  engines). Hosts without systemd fall back to the previous detached
  spawn. The `agent-update` job refuses while an unscooped setup runs
  (ground truth), and the hub's 409 guard relaxes for agents that report
  the `scopeIsolation` hello capability (in-memory on the hub; old agents
  and pre-hello hubs keep the refusal).

### Changed

- **Versioning.** Every pull request that changes shipped behaviour bumps the
  lockstep version (fix → PATCH, feature → MINOR, incompatible → MAJOR) with
  its changelog entry, and the CI `version` job fails one that does not
  (`scripts/check-version-bump.py`). Dev deploy tags carry the version
  (`dev-<version>-<n>`).

- **Models list: the Runtime column is gone** (IR-269 / IRI-155). Runtime
  stays visible in the runtime filter chips and the drawer's header chip.

### Fixed

- **Register and Resume transfer work on a mount that hides the store's
  links** (IR-299 / IRI-183). Both sent modelctl the Hugging Face repository
  id of the unregistered cache entry. modelctl finds an id by listing the
  store's symlinks, which an SMB mount shows as directories, so every
  Register on a Spark failed with "has no active NAS model" for models that
  are in the store. The node page now sends the store name, which modelctl
  0.25.1 and newer resolve without the link. The row shows that name. When
  several store models share the repository there is one action per name,
  and when the repository isn't in the store there is no action and the row
  says so. The hub no longer records a repository id as a model on the node
  after such a job succeeds.

- **Sync from the NAS no longer fails with "no active NAS reference" without
  explanation** (IR-289 / IRI-173). An SMB mount shows the store's `active/`
  symlinks as directories, and modelctl `sync-local` only accepts a symlink.
  The node's inventory now lists the entries it cannot see as links
  (`store.unlinkedActive`) with a warning on the node page. Placement and
  setup transfers no longer offer a NAS sync to such a node: the Models page
  shows the reason, and transfers fall through to a push or an HF download.
  The agent also checks the store link before starting `sync-local` and
  fails at once with a plain message (unmounted share, missing entry, hidden
  link, dead mount). Nodes without a fresh inventory keep today's behaviour
  and rely on that check. No schema change.

- **The node page no longer warns that syncing "will not work" on a node
  where it does** (IR-291 / IRI-175 follow-up). A mount that shows the
  store's links as directories is a red warning only when the modelctl that
  runs the sync is older than 0.25.1 or unknown, and then it says how to
  fix it. On 0.25.1 or newer it is a quiet note that syncing works there.
  The agent's own store warning now states the requirement ("needs modelctl
  0.25.1 or newer") instead of a verdict.

- **Sync from the NAS works over SMB again on nodes running modelctl 0.25.1**
  (IR-291 / IRI-175). modelctl 0.25.1 finds the model from the store's
  update journal when the mount hides the `active/` symlink. For a node
  whose inventory reports modelctl 0.25.1 or newer for the user the sync
  runs as, placement and setup transfers offer the NAS sync again even when
  the node sees the link as a directory, and the hub tells the agent's
  `sync-local` check to let it through; the node page keeps the warning.
  An unknown or older version keeps the IR-289 behaviour. Raise the hub's
  modelctl pin to 0.25.1 to roll it out. The agent's fallback pin default
  (`IRORI_MODELCTL_PIN`) rises from 0.24.0 to **0.25.1**.

- **Store writes can no longer fall back to a node that cannot see the store
  properly** (IR-290 / IRI-174, ADR-0023, amends ADR-0009). Downloads,
  store deletes, repair and store cleanup run on the NAS node. A node that
  only mounts the store may run them only when its latest inventory proves a
  clean, recent view: read from the catalog, no warning, at least one
  model listed and no `active/` entry seen as a directory. No report counts
  as unsafe. The hub refuses such a job on any path with a message naming
  the node. That covers the store cleanup and quarantine jobs, card sync,
  and an HF `download` on a node that mounts the store. The download queue
  waits and drains when a writer is back, setup transfers no longer plan
  an HF download onto a node that sees the links as directories, and
  `GET /api/v1/store-writer` tells the Models page who may write or why
  nobody can; read-only checks still run on any node with the store. With the NAS agent down and
  Sparks on SMB, store writes now wait instead of running through SMB.

- **The hub serves the agent installer from any install path** (IRI-157):
  `/install-agent.sh`, `/irori-agent.service` and `/agent/irori-agent.mjs`
  failed (404) when the hub's files lived under a hidden directory (for
  example a checkout under `~/.herdr/`), because Express's `sendFile`
  rejects absolute paths with a dot segment. Client-side deep links (the SPA
  fallback) failed the same way. Both now send relative to their own directory.

- **Clock-cap drift no longer warns on GPUs that cannot report application
  clocks** (IR-259): on DGX Spark (GB10) the driver rejects
  `clocks.applications.sm`, so the GPU cap read-back is always null and every
  30 s sweep counted "null ≠ stored" as drift — permanently open warn
  findings on all three spark nodes. An all-null read-back is now treated as
  unmeasurable (the same contract as the CPU guard); the comparison stays on
  when at least one card reports a real ceiling, so a genuinely reverted card
  still warns. The finding's durable "~N min" window is derived from the
  finding's `since` instead of the in-memory streak, which reset on every
  hub restart.

- **DGX OTA visibility** (round 15, IR-257/IR-258): real DGX Spark images
  carry `DGX_SWBUILD_VERSION`/`DGX_OTA_VERSION` in `/etc/dgx-release` (no
  `DGX_OS_VERSION`/`DGX_OS_LINE`), so the OS half of the update posture was
  permanently blind — the parser now prefers `DGX_OTA_VERSION`, and a node
  one OTA behind the baseline (dgx1: 7.5.0 vs 7.6.0) correctly reads
  "behind" — IR-257. Pending NVIDIA/DGX packages (the DGX OTA channel — what
  the DGX dashboard's "System Update Available" banner reads) are counted
  from the same read-only apt simulation, shown as their own Updates-card
  row, and flip the posture to "behind"; IR-243's non-verdict rule stays for
  generic Ubuntu counts — IR-258. Both reach the fleet on the next agent
  rollout.

- **Node page feedback round 14** (epic IR-250): the "Install modelctl for
  …" button actually dispatches again — a computed ref used without
  `.value` in script made the guard always true and every click silently
  no-op (IR-251). The agent no longer refuses that install for a cache user
  without a modelctl: it resolves the passwd home (IRI-045 resolver)
  instead of demanding the per-user binary the install creates — the
  catch-22 behind the guaranteed `no modelctl for cache user` failure that
  also broke the IR-247 auto-install (IR-251). Contentless sections render
  nothing: the Inference cell,
  the Updates card, and every chart card hide when they have no data, the
  permanent "store catalog renders on the store node" filler is gone, and
  transient/actionable states stay (IR-253). A confirmed `agent-update`
  voids the node's cached inventory report (the old report is the old
  bundle's truth — the `DGX_NAME="DGX Spark"` garbage outlived the update),
  and the Updates card shows the report's age so a stale row cannot pose as
  fresh (IR-255). Firmware updates render as device rows with an explicit
  `fwupdPresent` signal instead of a tooltip chip (IR-256). The
  clock-cap-drift finding reads in plain language — "stored cap not in
  effect ~N min" — and its tooltip explains the goal and the remedy
  (IR-254). The header is restructured: the Nodes breadcrumb is the back
  link, identity details demote to one muted meta line, and everything but
  Wake/Shut down folds into a single "Node actions" menu (IR-252,
  mockup-approved `mockups/node-head.html`).

- **UI feedback rounds 10–12** (epic IR-237): the collapsed 68px rail centers
  on one 34px axis (the three inert centering rules are real flex now,
  mirrored into the round-8 mockup) — IR-238. The hub-disk banner names its
  measured filesystem (`hub VM filesystem, HUB_DISK_PATH=…`) and offers a
  copyable runbook instead of prose, refuting the NAS assumption in place —
  IR-239. Cleanup apply refreshes the UI without a reload: a settled
  hygiene-clean auto-follows with a fresh audit, the banner/ServeView
  reclaim estimates refetch on findings changes and drawer close, open
  findings update their observed value at each evaluation, and a reconnect
  reconciles findings — IR-240. Download failures say why: modelctl
  preflight refusals land in the queue rows, the Overview feed terminal
  line and the table (visible text, tooltip keeps the full message) —
  IR-244. The Community GB10 source polls the category-scoped latest feed
  (the site-wide weekly Top contained zero GB10 topics) ranked by last
  activity — IR-245. Per-user model jobs report `no modelctl for cache
  user … — install it …` instead of `unknown local cache user` when the
  passwd entry exists, a missing modelctl is auto-installed after the next
  inventory read, and the inventory UI offers the install action — IR-247.
  The activity feed summarizes full-payload JSON lines instead of dumping
  11 KB reports, and a refresh within 60 s reuses the report instead of
  dispatching a second identical job — IR-248. The Overview Updates panel
  populates: a daily `models-inventory` sweep re-collects for online nodes
  with stale/missing reports, the cards timer refreshes the panel,
  `/etc/dgx-release` parses `DGX_OS_VERSION` (was returning
  `DGX_NAME="DGX Spark"`), and generic apt upgradable counts no longer
  force the posture to "behind" — IR-243.

- **Analytics tokens lens renders again** (defect found during IR-196
  verification): the `/api/v1/analytics/:lens` catch-all was registered
  before the concrete `/api/v1/analytics/efficiency` and
  `/api/v1/analytics/token-reconciliation` routes and shadowed both with
  400 "unknown lens", so the whole tokens-lens load failed and
  reconciliation/efficiency never rendered from live data. The concrete
  routes now precede the catch-all, pinned by a route-order regression test.

- **Cleanup drawer fits without scrolling at desktop heights, and overlay
  scrims no longer lose to the topbar** (IR-229 follow-up): the drawer body
  is compressed to mockup density (audited-but-empty categories collapse to
  one-line micro rows — rationale, breakdown and weight bar only render
  when a category has something to reclaim; the checkbox contract is
  unchanged), the hygiene drawer caps at 92vh like the mockup, and the
  body scrollbar is a hairline fallback for data taller than the drawer.
  All overlay scrims (drawers, NodeModal, HubSettingsModal, ModelsView)
  rise from z-index 10 to 40 — the sticky topbar (z 20) was painting over
  the first ~28px of any tall drawer, clipping its title row.

## [0.7.0] — 2026-11-11

### Added

- **Bulk store delete** (IR-207): the Models page multi-selects store rows
  and dispatches ONE `nas-delete-batch` job to the store node — per-model
  plan → preflight → apply inside the agent, one structured output line per
  model plus a final summary, a failed model never stops the batch. The
  confirm modal lists every name with the catalog-sourced byte total and
  warns about serving setups that reference any selected model. The agent
  reports version 0.7.0; the action is gated on that version in the UI.
- **Staging & quarantine audit** (IR-207): the node cleanup drawer audits
  the store's `.staging` including the hidden dot-dirs `staging-audit`
  cannot see — `.active-quarantine` trees per model (prunable through
  `modelctl cleanup-quarantine`, which validates the repaired reference
  before deleting) and `.cleanup-quarantine` trees (report-only until
  modelctl grows a prune command), with per-tree sizes, totals, and the
  statfs freed-bytes delta.
- **Download free-space floor** (IR-207): `download` and `download-queue`
  jobs refuse to start when the store volume's free space is below
  `IRORI_MIN_STORE_FREE_BYTES` (default 1.5 TiB; `0` disables), naming the
  measured free space and the floor.

### Fixed

- **Models cache self-heal** (2026-11-10): the hub prunes `model_meta` rows
  absent from a complete `catalog` frame and re-reads the catalog after
  failed store-mutating settles, so out-of-band store changes reconcile
  without manual surgery.

## [0.6.0] — 2026-11-06

### Added

- **Clock caps re-apply on node online** (IR-189): every authenticated agent
  hello now re-asserts the stored GPU/CPU caps — the hub reads the live
  clocks, compares each side with the applied ceiling, and re-applies only
  what drifted, without touching persistence. This is the SPEC §10 promise
  that was never implemented; a DGX OS component rewriting
  `scaling_max_freq` after boot no longer silently reverts a cap.
- **Clock-cap drift health rule** (IR-189): a `clock_cap_drift` rule trips
  after 4 consecutive 30 s sweeps (two minutes) of a live ceiling differing
  from the stored cap. Offline nodes and unreadable readings never breach.
- **Fleet-wide clock caps** (IR-189): `POST /api/v1/clock-cap` applies the
  per-side cap contract to every enabled spark node and returns per-node
  results (200 all, 207 partial, 502 none); the Overview page gains the
  matching control.

### Fixed

- **Boot migrations converge an out-of-band schema** (IR-188): the hub no
  longer boots `db:false` when its schema exists without matching
  `drizzle.__drizzle_migrations` rows. Pending is decided by hash membership
  instead of a `MAX(created_at)` watermark, and duplicate-object SQLSTATEs
  (42P07/42701/42P06/42710/42723) are tolerated per statement and logged with
  the journal tag, so the migration is recorded and the boot proceeds. Any
  other error still rolls that migration back and fails the boot.
- **Agent frame trace no longer logs at error level** (IR-190): every routine
  agent frame (usage-batch, log-batch, setup-event, job-output) was written
  with `log.error`, so the hub log was a wall of level-50 lines and real
  failures were invisible. The trace is now `log.debug`; the parse-failure
  line above it stays at error.

## [0.5.1] — 2026-11-05

Node-page feedback round 6 and CPU underclocking (IR-180). The node page gets
a readable header, preset clock caps for GPU **and** CPU, temperature overlays
on the history charts, and network rows that stay inside their card. Wire
changes are additive; the CPU half needs the 0.5.1 agent.

### Added

- **CPU underclock** (IR-185/IR-186): a per-policy `cpufreq`
  `scaling_max_freq` ceiling (`min(cap, cpuinfo_max_freq)`, clamped to the
  policy minimum) applied by the root agent, with presets 1400/2000/2800 MHz,
  a per-cluster effective read-back, and a boot-time re-apply oneshot
  (`irori-cpu-clock-cap.service`). A cap is a uniform ceiling: 2800 limits
  both GB10 clusters. `clocks-set` gains `cpuMaxMHz`, `clocks-get-result`
  gains an optional `cpu` block (absent = older agent, `null` = no cpufreq),
  and `nodes` gains `cpu_clock_cap_mhz`/`cpu_clock_cap_persistent`
  (migration 0023).
- **GPU clock cap presets** (IR-182): the SM cap is a select
  (1800/2000/2200/3000 MHz) that keeps a stored non-preset value visible as
  `(current)`.
- **Temperature overlay** (IR-183): the CPU and GPU history charts draw the
  bucket-average temperature as a dashed second series on its own scale, with
  a two-row tooltip and a legend.
- **Node header and network rows** (IR-181/IR-184): the header action row
  wraps instead of squeezing the title to one glyph per line, and interface
  address lists wrap inside the card.
- **Reconnect-storm detection + process guards** (IR-179): a per-node
  `node-online` journal-rate health rule (seeded, webhook-capable) trips on
  crash-loop reconnect patterns; `unhandledRejection`/`uncaughtException`
  handlers log structured diagnostics and surface counters on `/metrics`.

### Changed

- **Clock-cap API** (IR-185): `PUT /api/v1/nodes/:id/clock-cap` moves the GPU
  and CPU caps independently (absent = untouched, `null` = clear), bounds
  values to 300–4000 MHz, applies one agent frame per side and reports
  per-side results, so a landed half is stored even when the other fails.
  `POST /clocks` is a one-shot apply that never touches persistence.
- **Agent usage size-bounding** (IR-178): batches are budgeted on serialized
  row bytes (base64 parts + non-part payload — the wire unit) instead of gz
  bytes with a first-event bypass; single events over
  `USAGE_EVENT_HARD_CAP_BYTES` (56 MB) are quarantined with metadata kept,
  and a 1009 close halves the next take until a batch acks.

### Fixed

- **GB10 clocks query** (IR-187): `clocks.applications.sm` is not a valid
  `--query-gpu` field on the GB10 driver and one bad field failed the whole
  call, so `GET /api/v1/nodes/:id/clocks` answered 502 on every Spark. The
  base query now carries the six valid fields; the application clock is a
  separate best-effort probe.
- **Migration watermark** (IR-124): a future-dated journal `when` (0019)
  made drizzle skip every later migration on any database that applied it.
  `migrate()` now restores impossible `created_at` values from the journal
  before running the migrator, and logs what it rewrote.
- **Node DTO clock caps** (IR-124): the node payload now projects
  `gpuClockCap*`/`cpuClockCap*`, so the controls re-seed from the registry
  instead of reading as "no cap" after every navigation.
- **Persistent clear** (IR-124): clearing a cap with `persistent` now reaches
  the agent and removes the boot-time unit (it used to be a 400, leaving a
  stale oneshot that resurrected the cap at the next boot).
- **Agent-update settlement** (IR-124 rollout): the agent's own restart kills
  the `systemd-run` child, so the dying agent reported `job-done failed` with
  a null exit code while the update had actually landed. That frame is now
  ignored — the version check (or the grace reaper) owns the row — so a
  successful rollout no longer shows as failed.
- **Hub survives oversized agent frames** (IR-176/IR-177): an agent
  usage-batch frame over the WS cap no longer kills the hub with an
  unhandled socket error — it is logged and closed 1009; the frame cap is
  env-tunable (`IRORI_MAX_FRAME_BYTES`). Deployed as the 2026-11-04 incident
  hotfix (`dev-0.3.0-67`).

## [0.5.0] — 2026-11-04

The observability epic (IR-157): fleet-wide costs, energy, health, logs and
traces — plus transfer hardening and capture/token-coverage fixes. Nothing
breaking; all new capability is additive to existing endpoints and the wire
schema.

### Added

- **Cost engine** (IRI-072): per-model pricing snapshots with hour+day
  bucket stamping and a resumable backfill; every usage surface gained cost
  fields priced per model, with an unset-pricing CTA where no snapshot
  exists (IRI-074).
- **Tokens lens** (IRI-075/076): computed/cached token split with
  delta-vs-previous tiles, cache-hit rates, setup grouping, insight line,
  CSV export, and an hourly cost trend from per-bucket ledger pricing;
  retry-waste view (superseded attempts priced per client key), cost of
  errors by signature, and per-session chat cost.
- **Trace inspector** (IRI-079): typed queue/prefill/decode timings parsed
  from engine meta, a span-tree endpoint, request-drawer waterfall with p50
  comparison, failing-segment highlight and audit cross-link.
- **Energy per token** (IRI-073): Wh-per-token efficiency endpoint joining
  power buckets with the token ledger.
- **Health + alerts** (IRI-069): rules engine with webhook alerts and a
  Prometheus `/metrics` export (flag-gated); web thresholds now come from
  the API.
- **Power actions** (IRI-068): armed shutdown, Wake-on-LAN and persistent
  clock cap per node.
- **Telemetry parity** (IRI-067): link detail, storage I/O, memory
  bandwidth and kernel counters, plus clock endpoints.
- **Token coverage** (IRI-071): sglang cumulative token counters on the
  agent and ledger-vs-capture reconciliation with a divergence warn chip.
- **Durable logs + audit** (IRI-077/078): ring-buffered log pipeline with
  levels, search and typed retention that survives agent restarts
  (engine-log capture included), plus an audit/event journal with a
  cleanup drawer.
- **Usage quarantine** (IRI-070): rejected usage events are quarantined
  instead of dropped; requests store W3C trace ids.
- **Version provenance** (IRI-080): per-node agent/uv/catalog versions with
  a drift endpoint and a VERSIONS section in node detail.
- **Fleet posture** (IRI-081): OS/firmware/driver update availability per
  node.
- **Curated recipes** (IRI-082): recipe catalog with staged installs into
  the serve wizard.
- **Community intelligence** (IRI-083): external pollers and a community
  page.
- **Transfers** (IR-133/134/148): orphaned transfers adopt with a Resume
  CTA, relay-busy names the blocking job, and the setup-log feed relaxes to
  ~10 fps while starting.
- **Security**: forced body-parser ≥2.4.0 (high), glob ≥14.0.2 and
  minimatch ≥11.0.1 (dependabot alerts).

### Changed

- Poll truth defers to the probe; stop is always forwarded (IR-151).

### Fixed

- Proxy captures OpenAI endpoints with or without the `/v1` prefix
  (IR-154), and tensorfold/exl3 probes emit cumulative token counters
  (IR-153).
- Placement reconciles node presence from the models-inventory report
  (IR-140).
- Boot-time schema repair heals journals ahead of the schema (live-fleet
  500 on `wol_mac`), and 5xx diagnostics surface the error message in the
  response body.

## [0.4.0] — 2026-10-31

Ten days of capability work since 0.3.0: usage phase 2 (retention, chats,
tools, client identity), OpenTelemetry export, cache-user execution
everywhere, push self-healing, job persistence across agent restarts, auto
node-role adjustment, and a serve-wizard/placement UX round. **Two
intentional behavior changes to call out:**

- **Serve start/stop scripts — and MODEL_PATH resolution — now run as the
  node's `cacheUser`** instead of the agent user (root). A cache user needs
  GPU device access and must own the model paths (IRI-045 / IR-120,
  ADR-0015).
- **Node roles auto-derive from serving-setup membership** (head over worker
  over standalone) on every setup create/edit/remove; a manual role still
  works but is overwritten the next time that node's membership changes
  (IRI-050).

### Added

- **Usage phase 2** (IR-52/53/54/55, ADR-0010): opt-in per-setup body
  retention (sha256-addressed gzip parts deduped across turns, global caps,
  migration 0012), read-time chat chaining with byte-exact reconstruction
  (`#/chats`), tool-call attribution with exact largest-remainder token
  shares (migration 0014), and per-client issued keys with
  `X-Irori-Project` / `X-Irori-Agent-Type` / `X-Irori-Client` headers,
  `X-Irori-Retry` lineage and an Agents tab (migration 0013).
- **Register-from-cache** (IR-104, ADR-0012): the models inventory lists
  unregistered `models--*` cache dirs per user and registers them via
  modelctl 0.23 `register-local` — hash-verified against the NAS object
  with no transfer.
- **Modelctl convergence** (IR-106, ADR-0013): the modelctl pin is a hub
  setting (`GET/PUT /api/v1/settings/modelctl-pin`, pushed to agents via
  config-update) and `modelctl-install` skips when the installed version
  already satisfies the pin — a stale env pin can no longer downgrade a
  newer binary; the hub auto-dispatches one install per below-pin cache user
  after every succeeded models-inventory read.
- **OpenTelemetry export** (IR-116/117): with `OTEL_EXPORTER_OTLP_ENDPOINT`
  set, the capture proxy emits one GenAI span per captured request (parented
  by the client's `traceparent`), the hub emits low-cardinality SERVER
  spans, and both server and agent export pino logs — fail-open, byte
  identical when unset, and no prompt/response content on any span or record.
- **Token macro views** (IR-118): five fleet stat tiles, by-cluster/by-node
  totals and per-model `total`/`cacheHitPct` columns in the Analytics tokens
  lens, sourced from whole-ledger engine counters (no capture proxy, no new
  tables, no pricing).
- **Push self-healing** (IR-112, ADR-0014): push jobs preflight the
  destination and self-provision its dependencies (rsync, per-user modelctl,
  authorized key exchange orchestrated by the hub) — a first-time dgx-to-dgx
  push no longer dies on an ambiguous "modelctl is not installed" error;
  private keys never leave the node and the hub stores no credentials.
- **Job persistence across agent restarts** (IR-131, migration 0019): agents
  persist active jobs, kill persisted process groups on boot and report them
  in `hello`; the hub settles any running/canceling row the fresh agent no
  longer reports instead of stranding it, and `jobs` gained cancel-requested
  and parsed-progress columns.
- **Transfer tracking and cancel** (IRI-048): a running sync-local/push
  stays reachable after its sheet closes — persistent op bar plus the global
  transfers dock, aggregate modelctl progress (bytes, percent, rate, eta),
  and a guarded cancel with honest offline/crash reconcile.
- **Auto node-role adjustment** (IRI-050): node roles derive from
  serving-setup membership (head over worker over standalone, dangling ids
  ignored) on every setup create/edit/remove, written as a write-only diff
  per changed node with a live config-update — workers probe detection-only
  at 10 s the moment they join a cluster; node delete strips dangling worker
  ids from setups so no ghost worker rows render.
- **Serve-wizard and placement UX round** (IRI-051): the wizard prefills the
  serving port on edit/duplicate, asks for a recipe folder plus start/stop
  names, and reviews grouped Runs / Port and health / Scripts / Environment
  with placement node names and env values; the model picker renders the
  whole catalog name-ordered (numeric, case-insensitive) in two columns; the
  placement table separates state from action with role subtext, and the job
  sheet carries target context plus a hub-parsed aggregate progress line
  with raw output collapsed and a live `syncing N%` chip from the SSE job
  store.
- **Always-available telemetry drawer** (IR-121): a footer Telemetry CTA
  docks the Overview event feed on every page (left edge resizable,
  persisted); `job` SSE frames carry `params` so mid-session transfers are
  labeled without a reload.
- **Settings and quants endpoints** (IR-101/106/118, IRI-016):
  `GET/PUT /api/v1/settings/*` for the HF token, cadence, energy/token cost
  and modelctl pin, plus `GET /api/v1/hf-quants` backing the download
  modal's Expand flow.

### Changed

- **Cache-user execution everywhere** (IRI-045/120, ADR-0015): transfers,
  local ops, inventory, MODEL_PATH resolution and serve start/stop all run
  through one `runuser` wrap (scrubbed HF/env, per-user binary and home); a
  missing per-user modelctl or passwd entry refuses with an actionable
  error instead of silently running as root.
- **Node roles are derived, not hand-maintained** (IRI-050) — see the
  behavior callout above.
- **Pushes default to four parallel streams** (IR-121/131): the agent
  defaults `push --jobs 4` and the hub emits no parsed progress for
  multi-stream transfers — the UI shows raw output rather than one stream's
  stats presented as an aggregate.
- **Overlay layers never stack** (IR-121/122, IRI-043): job output docks as
  a side sheet beside an open drawer on one shared scrim (backdrop closes
  the top layer first); destructive confirms render inline in the hosting
  surface; telemetry feed lines name the model.
- **Agent modelctl pin default raised to 0.23.0** (IR-104) and **0.22.0**
  (IR-75): register-local and download progress need the newer verbs.
- **Disk-hygiene clean CTA pins to the drawer bottom** (IR-120) instead of
  sitting below the fold behind the category rows.
- **CI/CD moved to the self-hosted runner** (PR #75): GitHub-hosted build
  minutes are exhausted, so the verify/docs-check/test gate runs on
  `iroiri-dev-vm` with a throwaway per-job Postgres cluster; the
  deploy job and rollback path are unchanged.

### Fixed

- **NAS store staging no longer counts as a compute node's reclaimable
  disk** (IRI-047): the `modelctl-staging` audit category is scoped to the
  store node by identity — 236 GB of orphaned staging used to render in
  every NAS-mounted node's Disk hygiene drawer and reclaimable total.
- **TensorFold 1.1+ engines misclassified as LM Studio** (IR-125): the probe
  prefers the `owned_by` classification so tensorfold-native builds keep
  their identity and metrics; queue depth and KV fall back to the shared
  `tensorfold:` prometheus series when the health payload lacks the classic
  counters.
- **Agent boot crash-looped on nodes with persisted setup state** (IR-125):
  the setup-driver re-attach ran before the transport existed and fataled on
  every restart; driver init now runs after the transport is built.
- **Setup edit deadlock on legacy worker rows** (IR-119, IRI-041): the
  wizard sanitizes stored worker lists (dedupe keep-first, drop
  NAS/self/unknown) on edit/duplicate so the first successful Save repairs
  rows created before IR-78 validation instead of failing every save path.
- **`set -u` start scripts no longer die on `$HOME`** (IRI-045): the driver
  injects the agent user's passwd home when neither the ambient env nor the
  setup env has one.
- **Node page UX** (IRI-034): probe-port (and role / NAS root / cache user)
  saves push a live `config-update` so agents stop probing removed ports
  immediately; idle ghost ports are hidden; the store catalog renders only
  on the store node; the History CPU card shows the current clock like the
  GPU card.
- **Engine output and cancel reconcile** (IR-124): setup logs stream into
  the shared hub feed throttled and deduped, and cancel reconcile is honest
  about what actually stopped.

## [0.3.0] — Agent onboarding, usage capture, download queue & overview

### Added

- **Hub-served agent onboarding** (IRI-011 / IR-57, ADR-0007): the hub serves
  `install-agent.sh`, `irori-agent.service` and its own version's agent bundle
  (`GET /agent/irori-agent.mjs`); the Add-node modal offers the download and a
  copyable install block — nodes need no GitHub reachability.
- **One-click agent updates** (IRI-012 / IR-58, ADR-0007): agents ≥ 0.3.0
  update themselves to the hub's version over the existing WS link
  (`POST /api/v1/nodes/:id/agent-update`); the bundle replace runs in a
  `systemd-run` transient unit, keeps the previous bundle as `.bak`, and the
  job settles from the node's next hello. Busy nodes (active job, running
  bench or setup) and agents older than 0.3.0 are refused — the latter get
  the install one-liner once.
- **LLM usage capture** (IRI-009 / IR-42…50, ADR-0008): opt-in per-setup
  pass-through capture proxy (`packages/proxy`) — byte-identical streaming,
  fail-open passive tee with backpressure; agent-side SQLite WAL buffer +
  batched WS sync (exactly-once by UUID, ack-driven deletion); Postgres
  `llm_requests` + ingest-time buckets with watermark-guarded hourly/daily
  rollups; retention 90 d raw / 1 y buckets; `/api/v1/usage/*` read API; the
  four Usage pages (Overview, Requests, Errors, Models) with URL-hash ranges
  and live SSE.
- **Overview v1** (IRI-013 / IR-59…62): fleet landing page with lens segment,
  head hero 6-stat serving grid, power card, NAS card and the all-in-one
  telemetry feed (bounded recent-events ring + `GET /api/v1/events/recent` +
  new `job-done`/`thermal` SSE emitters); worker PKG power row and
  disk-warn cleanup chip.
- **Server-side download queue + NAS placement** (IRI-014 / IR-63, ADR-0009):
  adding a download always queues (durable `download_queue` table, migration
  0011) — no more 409 dead-ends; pending entries drain as one
  `download-queue` batch on the NAS-preferred store node (shared
  `pickStoreNode` policy), dispatched on enqueue/settle/reaper tick/boot;
  per-entry reconcile from modelctl output; retry reuses published objects;
  web queue panel.
- **Bulk download modal** (IRI-015 / IR-64): paste one `owner/model` per line
  → deduped editable rows → one atomic batch (`POST /api/v1/downloads`
  `{downloads, jobs}`, 1–50, any invalid entry rejects all); the server-side
  reconcile prefers modelctl's `queue --json` results document (modelctl
  ≥ 0.21.0) with the terminal-line parser as fallback.
- `GET /api/v1/version` plus agent-version drift chips on the nodes list and
  drill-down with an Update action.
- `docs/CONFIGURATION.md`: the env surface for server, agent, and web.

### Changed

- `SPEC.md` §13 corrected to the shipped routes (removed the never-built
  `/:id/install-agent`, the wrong rotate path and the nonexistent
  `POST /api/v1/nodes/:id/test`).
- Agent modelctl pin default raised to 0.21.3; the `modelctl-install` job
  force-installs the pinned tag and hard-gates the installed version.
- Dev deploy tags move to `dev-<version>-<n>` (IR-67); historical tags keep
  their names.

### Fixed

- **Fleet self-update defects** (all found live during the 2026-10-21
  rollout): `systemd-run` argv `$`-expansion ate the update script's shell
  expansions (`--expand-environment=no`); the install job's `PATH` export
  degraded under the HOME-less agent unit (`/root/.local/bin`); the update
  syntax check moved to a `.mjs`-named file with the agent's pinned node.
- **Unresolvable agent-update jobs** (IR-68): the generic
  `POST /api/v1/nodes/:id/jobs` endpoint rejects `agent-update` (400, use the
  dedicated endpoint); `settleAgentUpdate` settles malformed jobs failed on
  hello instead of blocking the node forever.
- Capture proxy: response backpressure (upstream pauses when the client
  stops draining); capture-proxy leak on spawn failure (failed setup event
  now emitted); transport field typed for the `capture` param.
- Download queue: orphaned running rows (node deleted mid-batch) settle
  failed instead of wedging; concurrent remove no longer echoes undefined
  entries; usage-sync flush wrapped (agent crash guard).
- Docker image builds `@irori/proxy` (the agent bundle failed to resolve it).

## [0.2.0] — M7 Analytics, disk hygiene & packaging

### Added

- **Analytics section** (SPEC §9): five lenses over the rollup buckets —
  memory, decode, power, temps, tokens — groupable by serving cluster and by
  node, with 1h/24h/7d/30d/90d ranges. Temps read minute buckets for 7d with
  min/max pairs, 85/90 °C guide lines and throttle/crossing markers; power is
  **estimated, not wall-metered** (GPU board + CPU package + base overhead,
  clamped to the 240 W GB10 envelope, explicit coverage).
- **Token ledger** (per model, hourly + daily): generated/prompt/cached
  deltas diffed from the probes' cumulative counters (vLLM, llama.cpp, q27,
  ds4 publish them; other backends record coverage as "not detected").
- **Monthly energy archive** with Wh/token computed from the ledger.
- **Disk hygiene** (SPEC §11.6): read-only audit of eight clutter categories
  with per-category safety rationale; armed per-category clean (dry-run plan →
  typed node-name arm → staged streamed run) under an enforced protected set
  (modelctl registrations, running-container images, `/proc` open files,
  <24 h files, the NAS store); opt-in prevention (docker `daemon.json` log
  rotation + weekly always-safe pass); Cleanup drawer with Audit | History
  tabs and two-tier 80/90 % disk chips on node cards; placement capacity
  failures offer "Clean up disk — est. +N GB".
- **Packaging**: multi-arch (amd64+arm64) GHCR images for the `server` and
  `agent` roles on `v*` tags; agent install script + root systemd unit as
  release artifacts.

### Fixed

- Adversarial-review batch (PR #2): stale agent socket deregistering a
  reconnected node; CD rollback capturing the previous image after the build
  retagged it; transfer recovery skipping an interrupted stage; tool-eval
  400-retry sending a body without `messages`; daemonized engines becoming
  un-stoppable; unpinned `modelctl-install`; missing zombie-socket detection;
  terminal job/bench frames lost on disconnects stranding the one-active slot;
  ServeView frozen probe data and cross-card stage bleed; plus 20+ minor
  hardening and correctness fixes (see PR #2 for the full list).

## [0.1.0] — Foundations through benchmarks

- M1 walking skeleton, M2 telemetry core, M3 inference monitoring, M4 model
  supply chain, M5 serving orchestration, M6 benchmarks.
