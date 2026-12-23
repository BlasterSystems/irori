# Configuration

Where each component's configuration lives. Details and deployment context:
[DEPLOYMENT.md](DEPLOYMENT.md).

## Server

Env only (`loadConfig`); defaults as listed. `ENCRYPTION_KEY` is required
whenever `DATABASE_URL` is set (ADR-0002):

| Variable | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | none (boots degraded) | PostgreSQL connection string (ADR-0002). Unset boots degraded: `/readyz` answers 503 `phase:"no-database"` and the web shows "No database configured". |
| `ENCRYPTION_KEY` | required with `DATABASE_URL` | AES-256-GCM key for stored credentials/tokens (ADR-0002) |
| `PORT` | `3947` | HTTP listen port |
| `SNAPSHOT_RETENTION_HOURS` | `24` | DB snapshot pruning age (ADR-0006) |
| `MINUTE_KEEP_DAYS` | `7` | Minute-bucket retention |
| `HOUR_KEEP_DAYS` | `90` | Hour-bucket retention |
| `DAY_KEEP_DAYS` | `365` | Day-bucket retention |
| `AUDIT_KEEP_DAYS` | `365` | Durable audit-log retention (IRI-077); the event journal keeps a fixed 90 d |
| `LOG_KEEP_DAYS` | `30` | Durable log retention for rows below `warn` (IRI-078) |
| `LOG_WARN_KEEP_DAYS` | `180` | Durable log retention for `warn`+ rows (IRI-078) |
| `CADENCE_MS` | `2000` | Snapshot cadence handed to agents (bounded 1–60 s); the persisted setting (settings page) overrides it and is live-pushed via config-update |
| `HUB_DISK_PATH` | `/` | Filesystem the hub disk gauge watches for the `hub_disk_pct` health rule (IR-201); in the deployed container this is the container root. The gauge runs once per 30 s sweep, never per request |
| `IRORI_STATIC_DIR` | `apps/web/dist` | Served web assets |
| `IRORI_AGENT_ARTIFACTS_DIR` | bundled | Served agent installer/unit/bundle (ADR-0007) |
| `IRORI_GIT_TAG` | none | Deployed git tag surfaced in the version footer |
| `IRORI_HUB_NODES` | none | Comma-separated node ids or names the hub itself runs on (IR-351). Fleet shutdown/restart and the daily power schedule never act on them. Set it when the hub runs in a container on a Spark: detection from inside a container cannot see the host. Without it, a node whose host is loopback, one of the hub's own addresses, or does not resolve is left out. |

### Readiness and degraded mode (IR-372)

`GET /healthz` is liveness only (always `200 {ok:true, db, version}`). The
store-independent `GET /readyz` answers `200` only after boot wiring finishes
and Postgres is reachable; otherwise it answers `503` with the status fields
for the current phase (`starting`, `no-database`, `migrating`, `retrying`;
`reason` is `null` while starting/migrating and only `retrying` carries
`retryInMs`). A post-boot probe runs every 10 s (fixed `HUB_DB_PROBE_MS`),
flipping readiness and emitting a `hub-status` SSE transition on
outage/recovery. No extra environment variable is involved, and the wire
status never includes `DATABASE_URL`, credentials, or raw driver messages.

## Agent

The agent is configured via env only (`loadConfig`, no config file). All
variables are optional unless noted:

| Variable | Default | Purpose |
|---|---|---|
| `IRORI_SERVER_URL` | `ws://127.0.0.1:3947/agent-ws` | Hub WebSocket endpoint (`wss://HOST/agent-ws` behind a TLS reverse proxy) |
| `IRORI_NODE_TOKEN` | required | Per-node hello token (refuses to start without it) |
| `IRORI_CADENCE_MS` | `2000` | Snapshot cadence (server may override) |
| `IRORI_LLM_TARGETS` | none | `host:port,...` probe targets extending/overriding server-assigned ports |
| `IRORI_LLM_DETECT_ONLY` | off | Force detection-only LLM probes (no rates) |
| `IRORI_MODELCTL_PIN` | `0.26.0` | Fallback minimum modelctl version for the `modelctl-install` job; the hub's `modelctl_pin` setting (IR-105) overrides it via config-update and drives per-user auto-provisioning. With no hub pin, users with no modelctl at all are still provisioned at this version (IR-272) |
| `IRORI_MODELCTL_PATH` | `/root/.local/bin/modelctl` | Explicit modelctl binary |
| `IRORI_STATE_DIR` | `~/.local/state/irori-agent` | Persistent state: setup drivers, run logs, usage buffer |
| `IRORI_MIN_STORE_FREE_BYTES` | `1649267441664` (1.5 TiB) | Download floor (IR-213, IR-207): the job-start gate fails `download`/`download-queue` jobs when the store volume's free space (agent telemetry, snapshot-fresh) is below this, and the same value rides `--min-free-bytes` into modelctl so the per-file check covers the whole expected download; `0` disables both. The per-file check belongs to modelctl's download path — the gate protects the job boundary |
| `IRORI_USAGE_FLUSH_MS` | `30000` | Usage-buffer upload interval (ADR-0008) |
| `IRORI_LOG_FLUSH_MS` | `2000` | Durable log-buffer ship interval (IRI-078) |
| `IRORI_LOG_QUEUE_MAX` | `10000` | In-memory log queue cap before drop-oldest (IRI-078; buffer keeps 50k rows on disk) |
| `IRORI_USAGE_MAX_ROWS` | `200000` | Usage-buffer hard cap (drop-oldest) |
| `IRORI_HF_TOKEN` | none | Optional HF token handed to modelctl as `HF_TOKEN` (IRI-017) — enables gated/private repo downloads; never sent to the hub or stored in job params. Bootstrap fallback: a hub-set global token (IRI-019) wins over this env |

The per-node model inventory (IRI-028) needs no new env: the agent lists its
own cache via `IRORI_MODELCTL_PATH` and discovers every other user's cache
under `/home/*` + `/root` (requiring `<home>/.cache/huggingface` and an
executable `<home>/.local/bin/modelctl`), running `modelctl list --local` as
that user. Nodes whose agents predate the `models-inventory` job kind answer
its refresh with a visible failure until they are updated.

## Web

No runtime configuration; built static assets are served by the server.

### Shell menu, range store and Overview cards (IR-224)

The Overview range control and the Add node CTA live in the sidebar menu
(hamburger ≤900; the collapsed rail shows a range popover). The pick
persists in the browser under `irori.range` (default 24h) and drives the
serving heroes and the Token stats card; the power card is pinned to the
24h window and the Fleet now surfaces read live snapshots.

When an engine publishes no metrics (IR-320, IR-321), its hero says "no
engine metrics" and shows Decode and TTFT from captured requests over a
60 s window (IR-323/324), refreshed every 5 s and on usage events. Each
tile names its source and window (IR-327): the Decode primary is the
endpoint's aggregate rate, with the per-stream mean and the observed
in-flight count in the sub-label; for an engine behind a capture proxy the
figures come from the agent's ephemeral `llm-live` frame at the probe
cadence (IR-325/326). `dsgb10` (the pico-dgx-ds4 front-end) is probed as
its own backend; the deployed fork publishes a 13-series `tensorfold:`
`/metrics`, so the hero reads decode, prefill, gate queue, token counters,
mean TTFT, TPOT and in-flight context at the 2 s cadence and draws a
range-aware hero chart (IR-335): 30m from the 2 s probe ring, 1h/4h from
probe minute buckets, 24h/week/month from probe hour buckets, and the
captured fallback for a metrics-less engine at every range. Tiles stay 2 s
live values. KV-pool usage, slots and p95 are not published and stay `—`.
A lent ring shows a "ring lent" chip (IR-328, IR-330, ADR-0029).
The Atlas engine (`owned_by` `atlas-*`) is probed as the `atlas` backend
(IR-338): its `atlas_*` `/metrics` gives decode, prefill (prefix-cache reuse
excluded), running requests, TTFT p95 (engine histogram, cumulative since
the engine started) and mean, and token counters; the waiting queue, KV
cache, E2E and ITL are not published and stay `—`.
Token stats shows captured totals only while the token ledger has no tokens
in range; the usage API's ranges are coarser, so 30m reads the last 1h and
4h the last 24h, and the card's chip names the window used. Captured totals
carry no deltas. The sidebar
collapse persists under `irori.sidebar.collapsed`. Neither is a server
setting; both degrade to session-only when localStorage is unavailable.

The Disk hygiene drawer is a fixed-head/body/foot panel: it fits desktop
viewport heights without scrolling (audited-but-empty categories render as
one-line rows), and data taller than the drawer scrolls inside the body
behind a hairline scrollbar — the panel itself never scrolls. All overlay
scrims (drawers and modals) layer above the sticky topbar; nothing
here is server-configured.

### Usage capture matching (IRI-055)

The capture proxy records `POST` requests whose path is one of
`chat/completions`, `completions`, `embeddings`, `responses` — with or
without the `/v1/` prefix. Engines that serve both spellings (TensorFold
does) are therefore captured regardless of whether the client's provider
baseUrl includes `/v1`; the stored `endpoint` is always canonicalized to the
`/v1/` spelling. No configuration is involved — nothing to set.

### Setup bearer token (runtime, IRI-185, ADR-0026)

A serving setup may hold a bearer token for an engine whose API requires one.
It is entered in the Serve wizard (Scripts step, "API bearer token") or with
`apiKey` on `POST` / `PATCH /api/v1/setups`. Irori sends it as
`Authorization: Bearer …` on its own calls to that setup's port: the health
probe and benchmarks. Without it a token-protected engine is detected but its
setup reads `foreign`, never `healthy`.

The token is presented while the setup is starting or running. For an engine
started by hand (ADR-0026 §5, revised with ADR-0027): while an engine answers
the setup's port but its model cannot be read, no live setup there presents a
token, and no stop is under way on that port, the hub lends the token of the
most recently created stopped setup on that port to the probe, and to
benchmarks against that port. Once the model reads, the setup that declares it
adopts the engine and presents its own token. If the model reads as one the
lender does not declare, the loan ends and is not offered to that engine again. Put a token only on a setup whose port
you control on that node.

It is stored encrypted under `ENCRYPTION_KEY`, is never returned by the API
(reads say only `apiKeySet`), and is pushed to the head agent in
`config-update`, where it stays in memory. It is not passed to the start and
stop scripts and it does not authenticate clients: set the token in the
engine's own configuration as before, and keep sending it from your clients.
If `ENCRYPTION_KEY` changes, stored tokens can no longer be read; re-enter
them in each setup.

### Hub settings (runtime, IRI-019, IR-362)

Settings are a page at `#/settings`, not a modal. The topbar gear links to
it; the section rail carries Hub access, Snapshot cadence, Costs, and Alert
webhooks, each with its own deep link (`#/settings/hub`,
`#/settings/cadence`, `#/settings/costs`, `#/settings/webhooks`), and the
audit log link opens the settings-filtered audit view. The page uses the
app's normal document scroll, so no dialog height contract can clip it.

The global HF token is defined there (or via
`PUT /api/v1/settings/hf-token` — `{ "hfToken": "hf_…" }` sets, `null`
clears). It lives in the `settings` table, is pushed to online agents via
`config-update` (offline agents pick it up on their next hello), and always
wins over the agent's `IRORI_HF_TOKEN`. `GET /api/v1/settings/hf-token` is
presence-only — the token itself never appears in a response body. The token
is always optional; when unset, modelctl runs without `HF_TOKEN` and the
quants listing sends no Authorization header.

The energy and token cost sections keep independent currencies: changing
one section's currency never rewrites the other's stored value, and each
section saves its currency with its prices.

### Network settings (runtime, ADR-0021)

`GET`/`PUT /api/v1/settings/network` (a `network` row in the `settings`
table; no environment variable). Any subset may be sent; unknown keys and
out-of-range values are rejected, and an invalid stored value reads as the
defaults.

| Key | Default | Effect |
|---|---|---|
| `testsEnabled` | `true` | On-demand link tests (iperf3 / RDMA). `false` refuses new tests with `409`. |
| `liveEnabled` | `true` | Opt-in live rates. `false` ends every lease and stops the agents' streams. |
| `pushTransport` | `ssh` | How a push moves its bulk data (ADR-0025). `rsyncd` sends it to a one-shot rsync daemon on the destination's fabric addresses: faster, **not encrypted**. Used only on a direct fabric link (never a switched subnet) and for a source whose modelctl is 0.26.0 or newer; otherwise the push stays on ssh. The destination listens on TCP 18730–18793 of its fabric addresses for the length of the push. |
| `probeIntervalS` | `10` | Agent fabric ping prober interval, 0–3600 s; `0` turns it off. Pushed to online agents via `config-update`; agents on an older hub keep 10 s. |

A `PUT` re-sends `config-update` to every online agent. Link tests also
install `iperf3` and `perftest` on demand (apt, no parameters); there is no
setting for the listener ports (iperf3 5201–5210, perftest 18515–18524).

### Alert webhooks (runtime, IR-241, IR-365)

Per-rule push alarms live in the settings page (`#/settings/webhooks`): each
health rule takes an optional webhook URL via the existing
`PUT /api/v1/health/rules/:id` (`{ "webhookUrl": "https://…" }` sets, `null`
clears; any other PUT body fields are optional partial patches). The list
uses two-line rows (name and channel state on line one, state and actions on
line two), one editor at a time, and a two-step Clear because the URL is
never echoed back. Rules beyond eight collapse behind a "Show all" control.
The URL is stored encrypted in `secrets` (`health:webhook:<ruleId>`) with an
`alert_channels` row — the wire form `GET /api/v1/health/rules` exposes only
a boolean `hasWebhook`, never the URL. On a rule transition the hub POSTs
`{ rule, metric, severity, state, nodeId, summary, observed, at }` to the
URL (appear is cooldown-bounded; clear is always sent). Setting/clearing is
audited as `health.rule.put`.

## Agent tooling (refract v0.5.0)

The agent setup is recorded in `.refract.md` (facts, enabled features, and a
SHA-256 for every file refract wrote). Re-run or upgrade it through the
`refract` skill; do not hand-edit managed files outside that flow. The
per-platform files (hooks, settings, MCP, subagents) are tabulated in
[PLATFORM_SUPPORT.md](PLATFORM_SUPPORT.md#agent-tooling-configuration-refract-v050).

Turn-end test hooks: the Claude Code `Stop` hook stays off. The omp
`agent_end` hook is back since refract v0.5.0 (2026-12-01). omp caps every
extension event handler at a hard-coded 30 000 ms with no settings key
(`EXTENSION_HANDLER_TIMEOUT_MS` in the extension runner), which is why the
synchronous hook was removed in IRI-170 (2026-11-30). The v0.5.0 hook starts
`pnpm test` in the background and returns at once: one run in flight plus one
queued follow-up, a 120 s timeout, and a warning (never a block) when a run
fails or times out. A run that overlaps the agent's own `pnpm test` can time
out on a green suite (see PLATFORM_SUPPORT.md). Full-suite enforcement stays
with CI and the local validation workflow (`DEVELOPMENT_PROCESS.md` §5).
