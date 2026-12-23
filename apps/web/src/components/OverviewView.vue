<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import type { HardwareSnapshot, NodeInfo, SetupInfo } from "@irori/core";
import { analyticsRangeMs, CURRENCY_SYMBOL, GB10_SYSTEM_ENVELOPE_W, type AnalyticsSeries, type Currency, type LlmLivePort, type UsageRange } from "@irori/core";
import { live } from "../live";
import { tier } from "../tiers";
import HealthBanner from "./HealthBanner.vue";
import NodeCard from "./NodeCard.vue";
import NetworkCard from "./NetworkCard.vue";
import Tip from "./Tip.vue";
import LensChartVue from "./LensChart.vue";
import { fetchAnalytics, fetchLlmHistory, fetchLlmRecent, fetchUpdates, fetchUsageLive, fetchUsageOverview, setFleetClockCap, type FleetClockCapNode, type LlmHistoryPoint, type UpdatesResponse } from "../api";
import { capOptions, CPU_CLOCK_CAP_PRESETS, GPU_CLOCK_CAP_PRESETS } from "../detail-data";
import { downloadBytesLine, downloadEntryEta, downloadProgressPct, downloadSpeedView, fetchDownloadQueue, fetchModelsPage, formatEta, type DownloadQueueEntry } from "../models";
import { fetchSetups } from "../serve";
import { serverCadenceMs } from "../version";
import { capturedTokenTotals, overviewTokenTiles, pickTokenSource, type OverviewTokenTotals } from "../tokens-data";
import { energyCost, tokenCost } from "../cost-settings";
import {
  binFleetPower,
  capturedHeroFromLive,
  capturedRangeLabel,
  capturedRefreshDue,
  capturedSubLabel,
  capturedTtftSub,
  capturedUsageRange,
  coverageLabel,
  computeNasData,
  HERO_CAPTURED_WINDOW_S,
  heroWithCaptured,
  type CapturedHero,
  computePower,
  feedLines,
  fleetEnergyKwh,
  fleetPowerSeries,
  fleetTemps,
  fmtEnergy,
  granularityMs,
  engineReportsMetrics,
  heroBackendLabel,
  heroChartSourceLine,
  heroDataForPort,
  heroMetricsNote,
  heroSpark,
  heroStateView,
  heroTiles,
  hottestSourceLabel,
  OVERVIEW_RANGES,
  peakDecode,
  peakSubLabel,
  powerBarSlot,
  rangeWindowLabel,
  relativeTime,
  ringLentFromMeta,
  setupHeroRows,
  snapshotNodeWatts,
  TEMP_WARN_C,
  tokenTotals,
  type FleetPowerPoint,
  type HeroData,
  type HeroStateView,
  type HeroTiles,
  type OverviewRange,
} from "../overview";
import { fmtBytes, fmtBucket, fmtTps, fmtWatts, type LensChart } from "../analytics";
import { overviewRange } from "../range";
import { thresholds } from "../thresholds";
import { clampTipX } from "../sparkline";

const { sortedNodes } = live;
const totalCount = computed(() => sortedNodes.value.length);
const onlineCount = computed(() => sortedNodes.value.filter((n) => n.online).length);
/** Every spark node - heads included (they serve too); the NAS keeps its own card. */
const sparkNodes = computed(() => sortedNodes.value.filter((n) => n.kind !== "nas"));
const sparkIds = computed(() => new Set(sparkNodes.value.map((n) => n.id)));

// ─── fleet temperatures (IR-129): one always-on thermal surface; spark nodes
// only (the NAS has no thermal telemetry), hottest first, offline last.
const fleetTempData = computed(() =>
  fleetTemps(
    sparkNodes.value.map((n) => ({ id: n.id, name: n.name, online: n.online, snapshot: live.snapshots.get(n.id) })),
  ),
);

// ─── IR-189: fleet-wide clock caps — one action, per-node results ────────────
const fleetGpuCap = ref<string>("");
const fleetCpuCap = ref<string>("");
const fleetPersist = ref(false);
const fleetBusy = ref(false);
const fleetMsg = ref<string | null>(null);
const fleetError = ref<string | null>(null);
const fleetResults = ref<FleetClockCapNode[] | null>(null);
const fleetGpuOptions = capOptions(GPU_CLOCK_CAP_PRESETS, null);
const fleetCpuOptions = capOptions(CPU_CLOCK_CAP_PRESETS, null);

async function applyFleetCaps(clear: boolean): Promise<void> {
  fleetBusy.value = true;
  fleetError.value = null;
  fleetMsg.value = null;
  try {
    const gpu = clear ? null : fleetGpuCap.value === "" ? undefined : Number.parseInt(fleetGpuCap.value, 10);
    const cpu = clear ? null : fleetCpuCap.value === "" ? undefined : Number.parseInt(fleetCpuCap.value, 10);
    if (!clear && gpu === undefined && cpu === undefined) throw new Error("pick a GPU or CPU cap first");
    const out = await setFleetClockCap({ capMHz: gpu, cpuCapMHz: cpu, persistent: fleetPersist.value });
    fleetResults.value = out.results;
    fleetMsg.value = `${clear ? "cleared" : "applied"} on ${out.applied}/${out.results.length} nodes${out.failed > 0 ? ` · ${out.failed} failed` : ""}`;
    void live.refreshNodes();
  } catch (err: unknown) {
    fleetError.value = err instanceof Error ? err.message : String(err);
  } finally {
    fleetBusy.value = false;
  }
}

/** IR-198: per-side outcome as visible row text (was title-only chips). IR-199: ok sides name the applied cap (mockup S7/S8); failures keep the API error text. */
function fleetOutcomeText(r: FleetClockCapNode): string {
  return r.results.map((x) => (x.ok ? `${x.side.toUpperCase()} ${x.appliedMHz ?? "cleared"}` : `${x.side.toUpperCase()} failed — ${x.error ?? "unknown"}`)).join(" · ");
}

// ─── range (IR-224 S6): one persisted range owned by the shell menu (default
// 24h per the owner gate) — heroes and the token card follow it. The POWER
// CARD is the owner-revision exception: pinned to the 24 h window (default
// and 30 m included), it never follows the menu range.
const range = overviewRange;
const rangeLabel = computed(() => OVERVIEW_RANGES.find((r) => r.value === range.value)?.label ?? range.value);
const POWER_WINDOW: OverviewRange = "24h";
const nasNode = computed<NodeInfo | null>(() => sortedNodes.value.find((n) => n.kind === "nas") ?? null);

// ─── serving processes: one hero card per running setup, detected engines last ──

interface HeroProcess {
  key: string;
  title: string;
  kind: "single" | "cluster" | "engine";
  nodeId: string;
  nodeName: string;
  /** Cluster workers beyond the head (0 for single setups and engines). */
  workers: number;
  hero: HeroData;
  /** IR-320: the owning setup's status; null for an engine no setup owns. */
  setupStatus: SetupInfo["status"] | null;
  /** IR-320: the probe has identified the engine on the port. */
  detected: boolean;
  /** IR-320: the probe read at least one engine metric. */
  engineMetrics: boolean;
  /** IR-321: decode/TTFT on the card come from captured requests. */
  captured: boolean;
  /** IR-327: the capture-proxy live block for this port, when one exists. */
  live: LlmLivePort | null;
  /** IR-328: the engine lent its ring (dsgb10 /health state). */
  ringLent: boolean;
}

/** IR-321: captured-request figures per metrics-less hero (by process key),
 *  refreshed with the cards; a failed fetch keeps the last value. */
const capturedHeroes = ref<Map<string, CapturedHero>>(new Map());

/** Probe hero + captured stand-in (the probe always wins). */
function withCaptured(key: string, raw: HeroData): { hero: HeroData; captured: boolean } {
  const hero = heroWithCaptured(raw, capturedHeroes.value.get(key) ?? null);
  return { hero, captured: hero !== raw };
}

const setups = ref<SetupInfo[]>([]);

async function refreshSetups(): Promise<void> {
  if (!live.hubReady.value) return;
  try {
    setups.value = await fetchSetups();
  } catch {
    /* registry unavailable — heroes keep the last known state */
  }
}

const EMPTY_HERO: HeroData = {
  port: 0,
  backend: "unknown",
  model: null,
  decodeTps: null,
  prefillTps: null,
  queueRunning: null,
  queueWaiting: null,
  kvCachePct: null,
  ttftP95Ms: null,
  e2eP95Ms: null,
  itlP95Ms: null,
  cacheHitPct: null,
};

const heroProcesses = computed<HeroProcess[]>(() => {
  const processes: HeroProcess[] = [];
  const covered = new Set<string>();
  // IR-220 round-3 MAJOR: "starting" setups are heroes too — weights load
  // for tens of seconds and the surface must show that (state chip below).
  // IR-339: an engine the agent says a setup launched is that setup's,
  // whatever the row's status reads — never an "unmanaged" card; one card
  // per port (live rows first).
  const probeFor = (s: SetupInfo) => live.getLlm(s.headNodeId)?.ports?.find((p) => p.port === s.port) ?? null;
  for (const { setup: s, snap } of setupHeroRows(setups.value, probeFor)) {
    covered.add(`${s.headNodeId}:${s.port}`);
    const raw = snap === null ? { ...EMPTY_HERO, port: s.port, model: s.model } : heroDataForPort(snap);
    processes.push({
      key: s.id,
      title: s.name,
      kind: s.kind,
      nodeId: s.headNodeId,
      nodeName: live.nodes.get(s.headNodeId)?.name ?? "node",
      workers: s.nodes.length,
      ...withCaptured(s.id, raw),
      setupStatus: s.status,
      detected: snap?.detected === true,
      engineMetrics: engineReportsMetrics(raw),
      live: live.getLlmLive(s.headNodeId)?.ports.find((lp) => lp.port === s.port) ?? null,
      ringLent: ringLentFromMeta(snap?.engineMeta ?? null),
    });
  }
  // Engines probed on some node but managed by no setup still serve traffic —
  // a minimal card keeps them visible instead of only the node's inline line.
  for (const node of sortedNodes.value) {
    for (const p of live.getLlm(node.id)?.ports ?? []) {
      const key = `${node.id}:${p.port}`;
      if (covered.has(key) || p.detected !== true) continue;
      covered.add(key);
      const raw = heroDataForPort(p);
      processes.push({
        key: `engine-${key}`,
        title: p.model ?? `port ${p.port}`,
        kind: "engine",
        nodeId: node.id,
        nodeName: node.name,
        workers: 0,
        ...withCaptured(`engine-${key}`, raw),
        setupStatus: null,
        detected: true,
        engineMetrics: engineReportsMetrics(raw),
        live: live.getLlmLive(node.id)?.ports.find((lp) => lp.port === p.port) ?? null,
        ringLent: ringLentFromMeta(p.engineMeta ?? null),
      });
    }
  }
  return processes;
});

// ─── per-process 30m charts (one history fetch per distinct serving node) ────

interface HeroChartEntry {
  chart: LensChart;
  peak: number | null;
  granularity: string;
  /** IR-341: the live tier's actual covered window ("last 6 m"); unset for
   *  the history/captured tiers, which follow the selected range. */
  windowLabel?: string;
  /** IR-335: what built this chart — engine probe data or the captured aggregate. */
  source: "engine" | "captured";
}

const charts = ref<Map<string, HeroChartEntry>>(new Map());
let chartSeq = 0;

/** IR-335: the 30 m ring tier — the engine's own 2 s probes over the last
 *  half hour. Built only while the menu range is 30m (every other range
 *  reads the probe bucket chart below), and empty when the ring holds fewer
 *  than two passes so a short ring falls through to the buckets. */
const liveCharts = computed<Map<string, HeroChartEntry>>(() => {
  const out = new Map<string, HeroChartEntry>();
  if (range.value !== "30m") return out;
  for (const p of heroProcesses.value) {
    if (!p.engineMetrics) continue;
    const entries = live.getLlmHistory(p.nodeId);
    // Window against the newest probe's server time, not the browser clock:
    // a skewed workstation clock must not empty the chart.
    const newest = entries[entries.length - 1]?.serverTimeMs ?? 0;
    const points: LlmHistoryPoint[] = [];
    for (const entry of entries) {
      if (entry.serverTimeMs < newest - 1_800_000) continue;
      const port = entry.ports.find((x) => x.port === p.hero.port);
      if (port === undefined) continue;
      points.push({
        t: entry.serverTimeMs,
        decodeTps: port.decodeTps,
        prefillTps: port.prefillTps,
        queueRunning: port.queueRunning,
        queueWaiting: port.queueWaiting,
        kvCachePct: port.kvCachePct,
        ttftP95Ms: port.ttftP95Ms,
        samples: 1,
      });
    }
    if (points.length < 2) continue;
    // IR-341: name the ring's actual coverage — a fresh hub holds less than
    // 30 m, and the chart must not claim a window it does not show. The
    // legend always speaks the coverage; the peak sub-label only overrides
    // the granularity word when the ring is YOUNGER than the window (a
    // fully covered ring keeps "peak 30m N" byte-identical). IR-343: the
    // coverage label is one compact token (`last 6m`).
    const coverage = coverageLabel(points, 1_800_000);
    const windowLabel = coverage === "last 30m" ? undefined : coverage;
    out.set(p.key, {
      chart: heroSpark(points, coverage),
      peak: peakDecode(points),
      granularity: "30m",
      windowLabel,
      source: "engine",
    });
  }
  return out;
});

/** IR-335: the ring tier only exists at the 30m range (liveCharts is empty
 *  otherwise); every other range reads the bucket chart — probe minute/hour
 *  buckets, or the captured aggregate for a metrics-less engine. */
function chartFor(p: HeroProcess): HeroChartEntry | undefined {
  return (p.engineMetrics ? liveCharts.value.get(p.key) : undefined) ?? charts.value.get(p.key);
}

function chartSource(p: HeroProcess): "live" | "history" | null {
  if (p.engineMetrics && liveCharts.value.has(p.key)) return "live";
  return charts.value.has(p.key) ? "history" : null;
}

/** IR-335: the card's source line — source and window named (ADR-0029). */
function chartLineFor(p: HeroProcess): string {
  const kind = chartSource(p);
  const entry = chartFor(p);
  if (kind === null || entry === undefined) return "";
  return heroChartSourceLine(kind, entry.source, range.value, entry.granularity, entry.windowLabel);
}

/** IR-341: the chart's aria label names the actual window (live) or the
 *  selected range (bucket/captured tiers). */
function chartWindowLabel(p: HeroProcess): string {
  return chartFor(p)?.windowLabel ?? rangeWindowLabel(range.value);
}

/** IR-331/IR-335: seed the 30 m ring from the hub's in-memory ring on load
 *  and on entry to 30m; the SSE stream keeps appending either way. */
async function seedLiveCharts(): Promise<void> {
  if (!live.hubReady.value) return;
  const nodeIds = new Set(heroProcesses.value.map((p) => p.nodeId));
  for (const nodeId of nodeIds) {
    try {
      const entries = await fetchLlmRecent(nodeId, 1800);
      live.seedLlmHistory(
        nodeId,
        entries.map((e) => ({
          serverTimeMs: e.serverTimeMs,
          ports: e.ports,
          updatedAt: new Date(e.serverTimeMs).toISOString(),
        })),
      );
    } catch {
      // Older hub (clamp still 300) / no ring yet — the SSE stream fills it.
    }
  }
}

async function refreshCharts(): Promise<void> {
  if (!live.hubReady.value) return;
  const seq = ++chartSeq;
  const perNode = new Map<string, Set<number>>();
  for (const p of heroProcesses.value) {
    const ports = perNode.get(p.nodeId) ?? new Set<number>();
    ports.add(p.hero.port);
    perNode.set(p.nodeId, ports);
  }
  const next = new Map(charts.value); // failed nodes keep their last chart
  for (const [nodeId, ports] of perNode) {
    let series: Array<{ port: number; points: LlmHistoryPoint[] }> = [];
    let granularity = "hour";
    try {
      const hist = await fetchLlmHistory(nodeId, range.value);
      series = hist.series;
      granularity = hist.granularity;
    } catch {
      continue; // history unavailable — this node's chart stays as-is
    }
    if (seq !== chartSeq) return;
    for (const port of ports) {
      const points = series.find((s) => s.port === port)?.points;
      const process = heroProcesses.value.find((p) => p.nodeId === nodeId && p.hero.port === port);
      if (process === undefined) continue;
      // IR-327: an engine without engine metrics has no probe history —
      // chart the captured aggregate (Σ completion tokens / bucket) instead.
      if (
        (points === undefined || points.every((pt) => pt.decodeTps === null && pt.prefillTps === null)) &&
        process.hero.model !== null
      ) {
        const capturedPoints = await capturedChartPoints(nodeId, process.hero.model);
        if (capturedPoints === null || seq !== chartSeq) continue;
        next.set(process.key, {
          chart: heroSpark(capturedPoints, capturedRangeLabel(capturedUsageRange(range.value))),
          peak: peakDecode(capturedPoints),
          granularity: "hour",
          source: "captured",
        });
        continue;
      }
      if (points === undefined) continue;
      next.set(process.key, { chart: heroSpark(points, rangeWindowLabel(range.value)), peak: peakDecode(points), granularity, source: "engine" });
    }
  }
  if (seq === chartSeq) charts.value = next;
}

/** IR-327: captured aggregate decode per bucket for one node+model, mapped
 *  onto the hero chart's point shape. Null when the usage API has nothing. */
async function capturedChartPoints(nodeId: string, model: string): Promise<LlmHistoryPoint[] | null> {
  try {
    const res = await fetchUsageOverview(capturedUsageRange(range.value), { nodeId, model });
    if (res.series.length === 0) return null;
    const bucketS = granularityMs(res.granularity) / 1000;
    return res.series.map((p) => ({
      t: Date.parse(p.t),
      decodeTps: p.completionTokens > 0 ? p.completionTokens / bucketS : null,
      prefillTps: null,
      queueRunning: null,
      queueWaiting: null,
      kvCachePct: null,
      ttftP95Ms: null,
      samples: p.requests,
    }));
  } catch {
    return null;
  }
}

// ─── power + NAS store + token cards ────────────────────────────────────────

const rawPower = ref<AnalyticsSeries[]>([]);
const rawTokens = ref<AnalyticsSeries[]>([]);
const powerGranularity = ref<"minute" | "hour" | "day">("hour");
const nasModelCount = ref<number | null>(null);
const nasNewestAddedAt = ref<string | null>(null);

const nas = computed(() =>
  computeNasData(nasModelCount.value, nasNewestAddedAt.value, nasNode.value === null ? null : (live.snapshots.get(nasNode.value.id) ?? null)),
);
const storeText = computed(() =>
  nas.value.storeUsedBytes !== null && nas.value.storeTotalBytes !== null
    ? `${fmtBytes(nas.value.storeUsedBytes)} / ${fmtBytes(nas.value.storeTotalBytes)}`
    : null,
);
const newestText = computed(() => relativeTime(nas.value.newestAddedAt, Date.now()));

/** Fleet aggregation over spark nodes only (the NAS has no power/telemetry). */
const power = computed(() => computePower(rawPower.value.filter((s) => sparkIds.value.has(s.key))));
const fleetPoints = computed(() => fleetPowerSeries(rawPower.value, sparkIds.value));
const powerBars = computed(() => binFleetPower(fleetPoints.value, granularityMs(powerGranularity.value)));
const energyKwh = computed(() => fleetEnergyKwh(fleetPoints.value, granularityMs(powerGranularity.value)));
// IR-224 S7 (IR-231): all-nodes fleet scope — the server aggregate sums every
// node with ledger rows; the old NAS fold was spark-only (documented change).
const allNodeIds = computed(() => new Set(sortedNodes.value.map((n) => n.id)));
const tokenSum = computed(() => tokenTotals(rawTokens.value, allNodeIds.value));
const prevTokens = ref<AnalyticsSeries[]>([]);
const prevTokenSum = computed(() => tokenTotals(prevTokens.value, allNodeIds.value));
// No series at all = the ledger is unreachable — the coverage state, never
// dash-filled or zero-filled labels (owner rule).
const ledgerTotals = computed<OverviewTokenTotals | null>(() =>
  rawTokens.value.length === 0
    ? null
    : {
        total: tokenSum.value.input + tokenSum.value.generated,
        generated: tokenSum.value.generated,
        prompt: tokenSum.value.input,
        cached: tokenSum.value.cached,
      },
);
// IR-321: captured requests stand in when the ledger holds no tokens (engines
// that publish no counters). Usage ranges are coarser than the Overview's.
/** The last captured fetch, with the usage range it answered for: totals for
 *  another range are never shown under the current range's label. */
const capturedTokenFetch = ref<{
  range: UsageRange;
  totals: OverviewTokenTotals | null;
  costMinor: number | null;
  costCurrency: Currency | null;
} | null>(null);
const capturedTokenRange = computed(() => capturedUsageRange(range.value));
const capturedForRange = computed(() =>
  capturedTokenFetch.value !== null && capturedTokenFetch.value.range === capturedTokenRange.value ? capturedTokenFetch.value : null,
);
const capturedTokens = computed(() => capturedForRange.value?.totals ?? null);
const capturedTokenCostMinor = computed(() => capturedForRange.value?.costMinor ?? null);
const capturedTokenCostCurrency = computed(() => capturedForRange.value?.costCurrency ?? null);
const tokenSource = computed(() => pickTokenSource(ledgerTotals.value, capturedTokens.value));
const tokenChip = computed(() =>
  tokenSource.value === "captured"
    ? `■ captured · proxy requests · last ${capturedRangeLabel(capturedTokenRange.value)}`
    : `■ recorded · token ledger · last ${rangeLabel.value}`,
);
const tokenTiles = computed(() =>
  tokenSource.value === "captured"
    ? // The usage API has no previous-window offset: captured tiles carry no deltas.
      overviewTokenTiles(capturedTokens.value, null, capturedTokenCostMinor.value, capturedTokenCostCurrency.value)
    : overviewTokenTiles(
        ledgerTotals.value,
        prevTokens.value.length === 0
          ? null
          : {
              total: prevTokenSum.value.input + prevTokenSum.value.generated,
              generated: prevTokenSum.value.generated,
              prompt: prevTokenSum.value.input,
              cached: prevTokenSum.value.cached,
            },
        tokenCostMinor.value,
        tokenCostCurrency.value,
      ),
);
// IRI-072: server-priced; the web formats only.
const tokenCostMinor = ref<number | null>(null);
const tokenCostCurrency = ref<Currency | null>(null);
const currencySymbol = computed(() => {
  if (energyCost.value !== null) return CURRENCY_SYMBOL[energyCost.value.currency];
  if (tokenCost.value !== null) return CURRENCY_SYMBOL[tokenCost.value.currency];
  return null;
});
const fleetNowText = computed(() => {
  if (liveFleetNow.value !== null) return fmtWatts(liveFleetNow.value);
  return power.value.fleetNow !== null ? fmtWatts(power.value.fleetNow) : "—";
});
// IR-224 S6: Fleet now and the per-node barrows are NOW surfaces — at 24h the
// hub returns hour buckets, so they read live snapshots (minute-fresh) and
// never the range-fetched series.
const liveNodeWatts = computed(() => {
  const map = new Map<string, number | null>();
  for (const n of sparkNodes.value) {
    const snap = live.snapshots.get(n.id) ?? null;
    map.set(n.id, snap === null ? null : snapshotNodeWatts(snap));
  }
  return map;
});
const liveFleetNow = computed(() => {
  let total: number | null = null;
  for (const n of sparkNodes.value) {
    const w = liveNodeWatts.value.get(n.id) ?? null;
    if (w === null) continue;
    total = (total ?? 0) + w;
  }
  return total;
});
const energyKwhText = computed(() => {
  if (energyKwh.value === null) return null;
  const kwh = energyKwh.value;
  return kwh >= 100 ? kwh.toFixed(0) : kwh >= 10 ? kwh.toFixed(1) : kwh.toFixed(2);
});
const costText = computed(() => {
  if (energyKwh.value === null || energyCost.value === null) return null;
  return `≈ ${CURRENCY_SYMBOL[energyCost.value.currency]}${(energyKwh.value * energyCost.value.pricePerKwh).toFixed(2)}`;
});
const tokenCostTip = computed(() => {
  if (tokenCost.value === null) return "";
  const s = CURRENCY_SYMBOL[tokenCost.value.currency];
  return `(input − cached) × ${s}${tokenCost.value.input} + cached × ${s}${tokenCost.value.cached} + output × ${s}${tokenCost.value.output} · per Mtok`;
});

// Download queue: every download runs on the NAS store node — 10s poll.
const downloads = ref<DownloadQueueEntry[] | null>(null);
const activeDownload = computed(() => downloads.value?.find((e) => e.status === "running") ?? null);
const downloadEtaText = computed(() => {
  const e = activeDownload.value;
  if (e === null) return null;
  const eta = downloadEntryEta(e);
  return eta !== null ? `eta ${formatEta(eta)}` : null;
});
const downloadLineText = computed(() => {
  const e = activeDownload.value;
  if (e === null) return null;
  const pct = downloadProgressPct(e);
  const segs = [pct !== null ? `${pct}%` : "", downloadBytesLine(e) ?? "", downloadSpeedView(e)?.label ?? ""];
  return segs.filter((s) => s !== "").join(" · ") || null;
});

async function refreshDownloads(): Promise<void> {
  if (!live.hubReady.value) return;
  try {
    downloads.value = await fetchDownloadQueue();
  } catch {
    /* store unavailable — keep the last known queue */
  }
}

/** IR-321: fleet totals from captured requests, fetched only while the ledger
 *  holds no tokens (otherwise the card shows the ledger). A failed fetch
 *  keeps the last value. */
async function refreshCapturedTokens(): Promise<void> {
  if (!live.hubReady.value) return;
  if (ledgerTotals.value !== null && ledgerTotals.value.total > 0) {
    capturedTokenFetch.value = null;
    return;
  }
  const usageRange = capturedTokenRange.value;
  try {
    const res = await fetchUsageOverview(usageRange);
    capturedTokenFetch.value = {
      range: usageRange,
      totals: capturedTokenTotals(res.kpis),
      // costCurrency null = no pricing configured (IRI-072): the tile says so.
      costMinor: res.costCurrency === null ? null : res.costMinor,
      costCurrency: res.costCurrency,
    };
  } catch {
    /* capture store unavailable — keep the last captured totals; they show
       only while they answer the current range (capturedForRange) */
  }
}

/** IR-321/324: captured decode/TTFT for each detected hero whose engine
 *  reports no metrics, by head node and probe model over a 60 s window.
 *  Probe values always win (`heroWithCaptured`); a failed fetch keeps the
 *  last value, whose age the sub-label shows. */
let capturedHeroSeq = 0;
let lastCapturedFetchMs = 0;
async function refreshCapturedHeroes(): Promise<void> {
  if (!live.hubReady.value) return;
  // The 5 s timer, the cards timer and usage-SSE refreshes can overlap: only
  // the newest call writes, so a slow older call never overwrites a newer one.
  const seq = ++capturedHeroSeq;
  lastCapturedFetchMs = Date.now();
  const next = new Map(capturedHeroes.value);
  const wanted = heroProcesses.value.filter((p) => p.detected && !p.engineMetrics && p.hero.model !== null);
  for (const key of next.keys()) if (!wanted.some((p) => p.key === key)) next.delete(key);
  await Promise.all(
    wanted.map(async (p) => {
      try {
        const res = await fetchUsageLive({ windowSec: HERO_CAPTURED_WINDOW_S, nodeId: p.nodeId, model: p.hero.model ?? undefined });
        next.set(p.key, capturedHeroFromLive(res, p.hero.model, Date.now()));
      } catch {
        /* capture store unavailable — this hero keeps its last values */
      }
    }),
  );
  if (seq === capturedHeroSeq) capturedHeroes.value = next;
}

async function refreshCards(): Promise<void> {
  if (!live.hubReady.value) return;
  try {
    // IR-224 S6: the power card is pinned to the 24 h window — energy, cost,
    // hourly chart and window avg never shrink with the menu range.
    const res = await fetchAnalytics("power", POWER_WINDOW, "node");
    rawPower.value = res.series;
    powerGranularity.value = res.granularity;
  } catch {
    // Analytics unavailable (degraded DB) — card stays empty.
  }
  try {
    const res = await fetchAnalytics("tokens", range.value, "node");
    rawTokens.value = res.series;
    // IRI-072: cost is computed server-side (per-model pricing) — the web
    // only formats.
    tokenCostMinor.value = res.costMinor;
    tokenCostCurrency.value = res.costCurrency;
    // IR-224 S7: ONE prev-window fetch feeds every delta tile (same window
    // shifted back one range — the IRI-075 idiom).
    const prev = await fetchAnalytics("tokens", range.value, "node", { offsetMs: analyticsRangeMs(range.value) });
    prevTokens.value = prev.series;
  } catch {
    // Ledger unavailable — the token stats stay empty.
    prevTokens.value = [];
  }
  await refreshCapturedTokens();
  try {
    const page = await fetchModelsPage(1, "", "recent");
    nasModelCount.value = page.total;
    nasNewestAddedAt.value = page.models[0]?.firstSeenAt ?? null;
  } catch {
    // Store unavailable — card stays empty.
  }
}

// ─── feed ───────────────────────────────────────────────────────────────────

const feed = computed(() =>
  feedLines(
    live.events.value,
    (id) => live.nodes.get(id)?.name ?? "node",
    120,
    (jobId) => live.jobs.get(jobId),
    // IR-244: failed download-queue terminal lines carry the queue row's reason.
    (name) => (downloads.value ?? []).find((d) => d.name === name)?.error ?? null,
  ),
);

// IR-109: the feed is newest-last in a scrolling box — keep the latest line in
// view by scrolling to the bottom whenever a line is added (owner ask).
const feedLog = ref<HTMLElement | null>(null);
watch(feed, async () => {
  await nextTick();
  if (feedLog.value !== null) feedLog.value.scrollTop = feedLog.value.scrollHeight;
});

// ─── lifecycle ──────────────────────────────────────────────────────────────

let processTimer: ReturnType<typeof setInterval> | null = null;
let cardsTimer: ReturnType<typeof setInterval> | null = null;
let downloadTimer: ReturnType<typeof setInterval> | null = null;
/** IR-324: metrics-less heroes refresh on their own 5 s cadence. */
let capturedTimer: ReturnType<typeof setInterval> | null = null;
/** IR-324: coalesces usage-SSE bursts into one refresh at the 2 s boundary. */
let capturedSseTimer: ReturnType<typeof setTimeout> | null = null;
/** IRI-081: fleet update posture vs upstream baseline (informational). */
const updateRows = ref<UpdatesResponse["nodes"]>([]);
const updateBaseline = ref<UpdatesResponse["baseline"]>(null);
const updatePostureChip = (p: string): string => (p === "up to date" ? "chip chip--ok" : p === "behind" || p === "pending reboot" ? "chip chip--warn" : "chip");
const refreshUpdates = (): void => {
  if (!live.hubReady.value) return;
  void fetchUpdates()
    .then((r) => {
      updateRows.value = r.nodes;
      updateBaseline.value = r.baseline;
    })
    .catch(() => {});
};

/** IR-373: one entry point for the mount + degraded → ready reload. */
function loadOverviewData(): void {
  if (!live.hubReady.value) return;
  void refreshCards();
  void refreshSetups().then(() => {
    void refreshCharts();
    void seedLiveCharts();
  });
  void refreshCharts();
  void seedLiveCharts();
  void refreshDownloads();
  refreshUpdates();
}

onMounted(() => {
  loadOverviewData();
  processTimer = setInterval(() => void refreshSetups(), 5_000);
  downloadTimer = setInterval(() => void refreshDownloads(), 10_000);
  // IR-324: only while a metrics-less hero exists; the fetch itself no-ops.
  capturedTimer = setInterval(() => {
    if (heroProcesses.value.some((p) => p.detected && !p.engineMetrics && p.hero.model !== null)) void refreshCapturedHeroes();
  }, 5_000);
  cardsTimer = setInterval(() => {
    void refreshCards();
    void refreshCharts();
    void refreshCapturedHeroes();
    void refreshUpdates(); // IR-243: the Updates panel is no longer mount-once
  }, 60_000);
});
watch(live.hubReady, (ready, was) => {
  if (ready && !was) loadOverviewData();
});
onUnmounted(() => {
  if (processTimer !== null) clearInterval(processTimer);
  if (cardsTimer !== null) clearInterval(cardsTimer);
  if (downloadTimer !== null) clearInterval(downloadTimer);
  if (capturedTimer !== null) clearInterval(capturedTimer);
  if (capturedSseTimer !== null) clearTimeout(capturedSseTimer);
});
// New or removed processes appear as soon as the registry poll lands.
watch(
  () => heroProcesses.value.map((p) => p.key).join("|"),
  () => {
    void refreshCharts();
    void seedLiveCharts();
  },
);
// IR-321: a hero that turns out to have no engine metrics gets its captured
// figures at once, not on the next 60 s card tick.
watch(
  () =>
    heroProcesses.value
      .filter((p) => p.detected && !p.engineMetrics)
      .map((p) => `${p.key}=${p.hero.model ?? ""}`)
      .join("|"),
  () => void refreshCapturedHeroes(),
);
// IR-324: new captured requests arrive as usage frames (batched by the agent).
// Refresh on the first one and coalesce bursts into one call at the 2 s mark.
watch(
  () => live.usageLatest.value[0]?.request.id ?? "",
  () => {
    if (capturedRefreshDue(lastCapturedFetchMs, Date.now())) {
      void refreshCapturedHeroes();
    } else if (capturedSseTimer === null) {
      capturedSseTimer = setTimeout(() => {
        capturedSseTimer = null;
        void refreshCapturedHeroes();
      }, 2_000);
    }
  },
);
// The range filter re-fetches every card and chart. IR-335: entering 30m
// re-seeds the ring so the 30 m tier shows the full window immediately.
watch(range, () => {
  void refreshCards();
  void refreshCharts();
  if (range.value === "30m") void seedLiveCharts();
});

/** IR-373: while degraded, the global shell banner owns the db_unavailable
 *  message; never render a second database-unavailable row here. */
const bannerFindings = computed(() =>
  live.hubReady.value
    ? live.findings.value
    : live.findings.value.filter((f) => f.metric !== "db_unavailable"),
);

// ─── formatting helpers ─────────────────────────────────────────────────────

function num(v: number | null | undefined): string {
  return typeof v === "number" ? String(Math.round(v)) : "—";
}

function ms(v: number | null | undefined): string {
  return typeof v === "number" ? `${Math.round(v)} ms` : "—";
}

function fmtChartTime(t: number): string {
  const d = new Date(t);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
}

/** IR-327: percent with the sign only when there is a value. */
function fmtPct(v: number | null): string {
  return v === null ? "—" : `${Math.round(v)}%`;
}

function powerBarPct(watts: number | null): number {
  return watts === null ? 0 : Math.min(100, (watts / GB10_SYSTEM_ENVELOPE_W) * 100);
}

// ─── hero visibility (IRI-025): hide what has no data, never leave dead space

/** IR-220: refresh-note footer — live status + cadence + fleet draw. */
const refreshNoteText = computed(() => {
  if (!live.connected.value) return "Offline — showing the last known state";
  const cadence = serverCadenceMs.value === null ? null : `${Math.round(serverCadenceMs.value / 1000)} s`;
  const parts = [cadence === null ? "Live" : `Live · ${cadence} cadence`];
  if (liveFleetNow.value !== null) parts.push(`fleet ${fmtWatts(liveFleetNow.value)}`);
  return parts.join(" · ");
});

/** IR-343/344/345: the grid follows the visible tiles — a null queue or KV
 *  tile is not rendered, so the class is derived from the count. Heroes with
 *  3 or 5 visible tiles get their own track (the base grid is 4-col; a
 *  3-tile hero would leave a dead cell); 6-tile heroes the existing --6. */
function heroGridClass(t: HeroTiles): string {
  const count = 2 + (t.queue !== null ? 1 : 0) + (t.kvPct !== null ? 1 : 0) + (t.showTtft ? 1 : 0) + (t.showItl ? 1 : 0);
  if (count >= 6) return "statgrid statgrid--6";
  if (count === 5) return "statgrid statgrid--5";
  if (count === 3) return "statgrid statgrid--3";
  return "statgrid";
}
/** IRI-159: the compact 4-tile hero splits internally (stats | sparkline);
 *  heroes with TTFT/ITL tiles keep the stacked body — six stat tiles need
 *  the full card width. */
function heroSplitClass(t: HeroTiles): string {
  return t.showTtft || t.showItl ? "card__body" : "card__body hero-split";
}
/** IR-327: the hero's tile view models — one pure function, one source per tile. */
const EMPTY_TILES: HeroTiles = {
  source: "none",
  decode: null,
  decodeSub: null,
  prefill: null,
  prefillSub: null,
  prefillBusy: false,
  queue: null,
  queueSub: "queue",
  kvPct: null,
  ttft: null,
  ttftLabel: "TTFT",
  ttftSub: null,
  showTtft: false,
  itl: null,
  latencyLabel: "ITL",
  showItl: false,
};
const heroTilesMap = computed(() => {
  const map = new Map<string, HeroTiles>();
  const now = Date.now();
  for (const p of heroProcesses.value) {
    const chart = chartFor(p) ?? null;
    map.set(
      p.key,
      heroTiles({
        hero: p.hero,
        engineMetrics: p.engineMetrics,
        live: p.live,
        captured: capturedHeroes.value.get(p.key) ?? null,
        peak: chart?.peak != null ? { granularity: chart.granularity, peak: chart.peak, windowLabel: chart.windowLabel } : null,
        nowMs: now,
      }),
    );
  }
  return map;
});
function tilesFor(p: HeroProcess): HeroTiles {
  return heroTilesMap.value.get(p.key) ?? EMPTY_TILES;
}

// ─── power bar chart geometry (600×90 viewBox, 240 W envelope at the top) ───

const BAR_VIEW_W = 600;
const BAR_TOP = 8;
const BAR_BOTTOM = 84;
const barStep = computed(() => BAR_VIEW_W / Math.max(1, powerBars.value.bars.length));
const barW = computed(() => Math.max(4, barStep.value * 0.57));
function barX(i: number): number {
  return i * barStep.value + (barStep.value - barW.value) / 2;
}
function barH(pct: number): number {
  return ((BAR_BOTTOM - BAR_TOP) * pct) / 100;
}
function barY(pct: number): number {
  return BAR_BOTTOM - barH(pct);
}

/** IR-97: nearest-bar hover drives a fixed-position .charttip (LensChart pattern). */
const barHover = ref<{ index: number; x: number; y: number } | null>(null);
function onBarMove(e: PointerEvent): void {
  const bars = powerBars.value.bars;
  const rect = (e.currentTarget as SVGElement).getBoundingClientRect();
  if (rect.width === 0 || bars.length === 0) {
    barHover.value = null;
    return;
  }
  const index = Math.max(0, Math.min(bars.length - 1, Math.floor(((e.clientX - rect.left) / rect.width) * bars.length)));
  barHover.value = { index, x: clampTipX(e.clientX), y: e.clientY };
}
const barTip = computed(() => {
  const h = barHover.value;
  if (h === null) return null;
  const b = powerBars.value.bars[h.index];
  if (b === undefined) return null;
  return { slot: powerBarSlot(b, powerGranularity.value), wh: b.wh, x: h.x, y: h.y };
});
const avgLineY = computed(() => {
  const avg = powerBars.value.avgW;
  if (avg === null) return null;
  return BAR_BOTTOM - ((BAR_BOTTOM - BAR_TOP) * Math.min(100, (avg / GB10_SYSTEM_ENVELOPE_W) * 100)) / 100;
});

// ─── hero head (IR-127): title + one mono meta line; chips only when degraded
// IR-103 rule: healthy is the absence of chrome — the only chips are a state
// chip (probe stale / weights loading) and never kind/backend/SERVING.

/** "tensorfold :8081 · DGX-1 +1 worker" (+ "· unmanaged" for probe-detected
 *  engines with no setup). An unprobed backend (weights still loading) is
 *  simply omitted — ":8081 · DGX-1". */
function heroMeta(p: HeroProcess): string {
  const label = heroBackendLabel(p.hero.backend, p.detected, p.engineMetrics);
  const backend = label === "" ? "" : `${label} `;
  const workers = p.kind === "cluster" && p.workers > 0 ? ` +${p.workers} worker${p.workers === 1 ? "" : "s"}` : "";
  const unmanaged = p.kind === "engine" ? " · unmanaged" : "";
  return `${backend}:${p.hero.port} · ${p.nodeName}${workers}${unmanaged}`;
}

/** A process whose node stopped answering has history, not live data. */
function isProbeStale(p: HeroProcess): boolean {
  const node = live.nodes.get(p.nodeId);
  return node !== undefined && !node.online;
}

/** IR-320: the chip follows the owning setup and probe detection, never an
 *  empty decode speed — an engine without metrics has none while serving. */
function heroChip(p: HeroProcess): HeroStateView | null {
  return heroStateView({ stale: isProbeStale(p), setupStatus: p.setupStatus, detected: p.detected, ringLent: p.ringLent });
}
function heroNote(p: HeroProcess): string | null {
  return heroMetricsNote({ stale: isProbeStale(p), detected: p.detected, engineMetrics: p.engineMetrics, source: tilesFor(p).source });
}
</script>

<template>
  <div class="pagehead">
    <div>
      <h1>Overview</h1>
      <p>
        <span class="mono faint">{{ totalCount }} nodes · {{ onlineCount }} online · {{ heroProcesses.length }} serving<template v-if="fleetTempData.hottest !== null"> · hottest <span :class="{ hot: fleetTempData.hottest.tempC >= TEMP_WARN_C }">{{ fleetTempData.hottest.name }} {{ hottestSourceLabel(fleetTempData.hottest.source) }} {{ fleetTempData.hottest.tempC }}°C</span></template></span>
      </p>
    </div>
    <!-- IR-224 S4/S6: the range control and the Add node CTA live in the shell
         menu now (sidebar tools; hamburger ≤900; collapsed-rail popover) —
         the pagehead carries only the title and the fleet summary. -->
  </div>

  <!-- IR-203: global infra banner — open fleet-scoped health findings
       (database unavailable, hub disk) plus IR-204's node-disk rows with the
       clean-up-disk CTA, above everything else. -->
  <HealthBanner :findings="bannerFindings" :nodes="sortedNodes" />

  <!-- IR-348: the fleet-temperatures card is gone on every tier — the page
       head's hottest summary names the hottest node, and the node cards keep
       their own GPU/CPU readings. IR-129's always-on strip duplicated both. -->

  <!-- Main + Rail shell (IRI-159, scope fixed by IR-285): the main column
       holds the serving hero → Nodes (2-col grid) → Power; the rail holds
       token stats, the NAS store card, fleet clock caps and the telemetry
       feed (all content-sized — no more half-empty cards). Updates and the
       Network card stay full-width below the shell (table ≥640px; the ring
       diagram wants the width). With more than one serving hero the shell
       flattens to full-width rows. -->
  <div class="ov-shell" :class="{ 'ov-shell--flat': heroProcesses.length > 1 }">
    <div class="maincol">
      <!-- Serving processes: one card per running setup, then detected engines -->
      <section v-if="heroProcesses.length > 0" class="hero-grid section-gap" :class="{ 'hero-grid--single': heroProcesses.length === 1 }">
        <article v-for="p in heroProcesses" :key="p.key" class="card" :class="{ 'card--stale': isProbeStale(p) }">
          <div class="card__head">
            <div class="row" style="min-width: 0;">
              <h3 class="hero__title" :title="p.title">{{ p.title }}</h3>
              <span class="hero__meta">{{ heroMeta(p) }}</span>
              <span v-if="heroChip(p) !== null" class="chip hero__state" :class="heroChip(p)!.cls"><span class="dot" :class="heroChip(p)!.dot" aria-hidden="true"></span> {{ heroChip(p)!.label }}</span>
            </div>
          </div>
          <div :class="heroSplitClass(tilesFor(p))">
            <div :class="heroGridClass(tilesFor(p))">
              <div class="stat"><span class="stat__label">Decode<Tip text="Tokens generated per second while the model answers. The sub-line names the peak bucket average and its window." /></span><span class="stat__value">{{ fmtTps(tilesFor(p).decode) }}</span><span v-if="tilesFor(p).decodeSub !== null" class="stat__sub">{{ tilesFor(p).decodeSub }}</span></div>
              <div class="stat"><span class="stat__label">Prefill<Tip text="Prompt tokens processed per second. Cache hit is the share of prompt tokens served from the prefix cache." /></span><span class="stat__value" :class="{ 'stat__value--working': tilesFor(p).prefill === null && tilesFor(p).prefillBusy }">{{ tilesFor(p).prefill !== null ? fmtTps(tilesFor(p).prefill) : tilesFor(p).prefillBusy ? "working" : "—" }}</span><span v-if="tilesFor(p).prefillSub !== null" class="stat__sub">{{ tilesFor(p).prefillSub }}</span></div>
              <div v-if="tilesFor(p).queue !== null" class="stat"><span class="stat__label">Queue<Tip align="end" text="Running requests are being served; waiting requests are queued before the gate. Wait is the average time spent queued." /></span><span class="stat__value">{{ tilesFor(p).queue }}</span><span class="stat__sub">{{ tilesFor(p).queueSub }}</span></div>
              <div v-if="tilesFor(p).kvPct !== null" class="stat"><span class="stat__label">KV cache<Tip align="end" text="Percentage of the engine's KV-cache memory in use. Hidden when the engine does not publish it." /></span><span class="stat__value">{{ fmtPct(tilesFor(p).kvPct) }}</span><div class="bar" style="margin-top: 6px;"><div class="bar__fill" :style="{ width: (tilesFor(p).kvPct ?? 0) + '%' }"></div></div></div>
              <div v-if="tilesFor(p).showTtft" class="stat"><span class="stat__label">{{ tilesFor(p).ttftLabel }}<Tip align="end" text="Time to first token. p95 is the 95th percentile; mean is the engine average. E2E is the full request latency when published." /></span><span class="stat__value">{{ ms(tilesFor(p).ttft) }}</span><span v-if="tilesFor(p).ttftSub !== null" class="stat__sub">{{ tilesFor(p).ttftSub }}</span></div>
              <div v-if="tilesFor(p).showItl" class="stat"><span class="stat__label">{{ tilesFor(p).latencyLabel }}<Tip align="end" text="Time per output token. Mean when the engine publishes a summary; p95 when it publishes a histogram. Never a mix of the two." /></span><span class="stat__value">{{ ms(tilesFor(p).itl) }}</span></div>
            </div>
            <!-- IR-128: sparklines hidden ONLY on small — shown on medium and
                 full (owner final call). IR-220: v1.1 legend swatches. -->
            <div v-if="tier !== 'small' && chartSource(p) !== null" class="hero-chart">
              <LensChartVue
                :chart="chartFor(p)!.chart"
                unit="tok/s"
                :format="fmtTps"
                labeled
                :time-format="fmtChartTime"
                :aria-label="`decode and prefill, ${chartWindowLabel(p)}`"
              />
              <p class="stat__sub" style="margin-top: 4px;">
                {{ chartLineFor(p) }}
              </p>
            </div>
          </div>
          <p v-if="heroNote(p) !== null" class="hero__note">{{ heroNote(p) }}</p>
        </article>
      </section>
      <div v-else class="ghost-grid" style="min-height: 120px; flex-direction: column; gap: 8px;">
        <span>{{ live.hubReady.value ? "nothing serving" : "hub data unavailable until the hub is ready" }}</span>
        <span v-if="live.hubReady.value" style="letter-spacing: 0; text-transform: none;">start a setup on the Serve page — it appears here while it runs</span>
      </div>

      <h2 class="h2-gap">Nodes</h2>
      <!-- IRI-159: 2-col node grid at any count — 1–3 nodes render without waste
           (the odd last card spans both columns), 4 nodes fill it exactly. -->
      <section v-if="sparkNodes.length > 0" class="nodes-grid">
        <NodeCard v-for="node in sparkNodes" :key="node.id" :node="node" :snapshot="live.snapshots.get(node.id) ?? null" />
      </section>
      <div v-else class="ghost-grid" style="min-height: 120px; flex-direction: column; gap: 8px;">
        <span>{{ totalCount === 0 ? (live.hubReady.value ? "no nodes yet" : "hub data unavailable until the hub is ready") : "no spark nodes" }}</span>
        <span v-if="totalCount === 0 && live.hubReady.value" style="letter-spacing: 0; text-transform: none;">add your first node → register the nas → download a model → serve</span>
      </div>

      <article class="card section-gap">
        <div class="card__head"><h3>Power</h3><span class="chip">estimated</span></div>
      <div class="card__body" style="padding-top: 12px;">
        <div class="statgrid statgrid--3">
          <div class="stat"><span class="stat__label">Fleet now<Tip text="fleet = sparks only · the NAS is excluded (no power telemetry)" /></span><span class="stat__value">{{ fleetNowText }}</span></div>
          <div class="stat"><span class="stat__label">Energy · 24 h<Tip text="average draw across the pinned 24 h window — the power card does not follow the menu range (IR-224)" /></span><span class="stat__value">{{ energyKwhText ?? "—" }}<template v-if="energyKwhText !== null"> <span class="stat__sub" style="display: inline;">kWh</span></template></span></div>
          <div class="stat"><span class="stat__label">Cost · 24 h<Tip v-if="energyCost !== null" :text="`@ ${energyCost.pricePerKwh} ${CURRENCY_SYMBOL[energyCost.currency]}/kWh · hub setting`" /></span><span class="stat__value">{{ costText ?? "—" }}</span></div>
        </div>
        <div style="margin-top: 10px;">
          <!-- IR-224 S6: per-node draws are live snapshot reads (minute-fresh),
               never the range-fetched hour buckets. -->
          <div v-for="n in sparkNodes" :key="n.id" class="barrow">
            <span>{{ n.name }}</span>
            <div class="bar"><div class="bar__fill" :style="{ width: powerBarPct(liveNodeWatts.get(n.id) ?? null) + '%' }"></div></div>
            <span class="val">{{ liveNodeWatts.get(n.id) === null ? "—" : fmtWatts(liveNodeWatts.get(n.id)) }}</span>
          </div>
          <p v-if="liveNodeWatts.size === 0 || [...liveNodeWatts.values()].every((w) => w === null)" class="stat__sub">waiting for node telemetry</p>
        </div>
        <div style="margin-top: 14px;">
          <span class="label">fleet draw<Tip text="pinned 24 h window · grey dashes = 240 W envelope (per-node clamp) · red dashes = window average · hover a bar for its slot and energy" /></span>
          <!-- IR-220: v1.1 labeled-chart idiom — y column, grid, x labels, legend. -->
          <div class="pwr">
            <div class="pwr__ycol" aria-hidden="true">
              <span class="pwr__y" :style="{ top: `${(BAR_TOP / 90) * 100}%` }">240</span>
              <span class="pwr__y" :style="{ top: `${(((BAR_TOP + BAR_BOTTOM) / 2) / 90) * 100}%` }">120</span>
              <span class="pwr__y" :style="{ top: `${(BAR_BOTTOM / 90) * 100}%` }">0</span>
            </div>
            <div class="pwr__plot">
              <span class="pwr__grid" :style="{ top: `${(BAR_TOP / 90) * 100}%` }"></span>
              <span class="pwr__grid" :style="{ top: `${(((BAR_TOP + BAR_BOTTOM) / 2) / 90) * 100}%` }"></span>
              <span class="pwr__grid" :style="{ top: `${(BAR_BOTTOM / 90) * 100}%` }"></span>
              <svg class="powerchart" viewBox="0 0 600 90" preserveAspectRatio="none" aria-hidden="true" @pointermove="onBarMove" @pointerleave="barHover = null">
                <rect v-for="(b, i) in powerBars.bars" :key="b.t" :x="barX(i)" :y="barY(b.pct)" :width="barW" :height="barH(b.pct)" fill="var(--ink)" :opacity="barHover === null || barHover.index === i ? 1 : 0.45" />
                <line x1="0" :y1="BAR_TOP" :x2="600" :y2="BAR_TOP" stroke="var(--ink-3)" stroke-width="1.25" stroke-dasharray="4 3" />
                <line v-if="avgLineY !== null" x1="0" :y1="avgLineY" :x2="600" :y2="avgLineY" stroke="var(--thread)" stroke-width="1.25" stroke-dasharray="4 3" />
                <line x1="0" y1="84" x2="600" y2="84" stroke="var(--border)" />
              </svg>
            </div>
          </div>
          <div class="pwr pwr__xrow" aria-hidden="true">
            <span>−24 h</span>
            <span class="pwr__now">now</span>
          </div>
          <div class="bs-legend" aria-hidden="true" style="margin-top: 8px;">
            <span><svg width="9" height="9" viewBox="0 0 9 9"><rect width="9" height="9" fill="var(--ink)"/></svg>fleet draw</span>
            <span v-if="powerBars.avgW !== null"><svg width="14" height="8" viewBox="0 0 14 8"><path d="M0 4 L14 4" stroke="var(--thread)" stroke-width="1.5" stroke-dasharray="4 3" fill="none"/></svg>window avg {{ Math.round(powerBars.avgW) }} W</span>
            <span><svg width="14" height="8" viewBox="0 0 14 8"><path d="M0 4 L14 4" stroke="var(--ink-3)" stroke-width="1.5" stroke-dasharray="4 3" fill="none"/></svg>240 W per-node envelope</span>
          </div>
          <div v-if="barTip !== null" class="charttip" :style="{ left: `${barTip.x}px`, top: `${barTip.y}px` }" aria-hidden="true">
            <div class="charttip__time">{{ barTip.slot }}</div>
            <div class="charttip__row">
              <span class="charttip__swatch" style="background: var(--ink)"></span>
              <span class="charttip__label">energy</span>
              <span class="charttip__value">{{ fmtEnergy(barTip.wh) }}</span>
            </div>
          </div>
        </div>
      </div>
    </article>
    </div>
    <aside class="rail">
      <!-- IRI-159: token stats join the rail — supersedes the IR-224 S7
           full-width row (tiles shrink from ~416px to rail width). The
           all-nodes fleet scope, prev-window deltas and the menu-range
           behaviour are unchanged. -->
      <section class="card section-gap">
        <div class="card__head"><h3>Token stats</h3><span class="chip">{{ tokenChip }}</span></div>
        <div class="card__body" style="padding-top: 12px;">
          <div class="statgrid statgrid--3">
            <div v-for="t in tokenTiles" :key="t.label" class="stat">
              <span class="stat__label">{{ t.label }}<Tip v-if="t.label === 'Cost' && tokenCost !== null" :text="tokenCostTip" /></span>
              <span class="stat__value">{{ t.value }}</span>
              <span v-if="t.sub !== null" class="stat__sub">{{ t.sub }}</span>
              <span v-if="t.deltaPct !== null" class="stat__delta" :class="t.deltaPct >= 0 ? 'up' : 'down'">{{ Math.abs(Math.round(t.deltaPct * 10) / 10) }}% vs prev. {{ rangeLabel }}</span>
              <span v-else-if="t.deltaPts !== null" class="stat__delta" :class="t.deltaPts >= 0 ? 'up' : 'down'">{{ Math.abs(Math.round(t.deltaPts * 10) / 10) }} pts vs prev. {{ rangeLabel }}</span>
            </div>
          </div>
        </div>
      </section>
      <article v-if="nasNode !== null" class="card section-gap">
        <div class="card__head"><h3>{{ nasNode.name }}</h3><span class="chip chip--accent">NAS store</span></div>
      <div class="card__body" style="padding-top: 12px;">
        <div class="stat"><span class="stat__label">Models</span><span class="stat__value">{{ nas.modelCount ?? "—" }}</span></div>
        <div v-if="storeText !== null" style="margin-top: 10px;" class="barrow">
          <span>store</span>
          <div class="bar"><div class="bar__fill" :style="{ width: (nas.storePct ?? 0) + '%' }"></div></div>
          <span class="val" :class="{ 'metric--hot': nas.storePct !== null && nas.storePct >= thresholds.diskWarnPct }">{{ storeText }}</span>
        </div>
        <p v-if="newestText !== null" class="stat__sub" style="margin-top: 10px;">newest added {{ newestText }}</p>
        <div v-if="activeDownload !== null" style="margin-top: 12px;">
          <div class="row row--between">
            <span class="row"><span class="dot dot--run" aria-hidden="true"></span><span class="mono" style="font-size: 12px;">{{ activeDownload.name }}</span></span>
            <span v-if="downloadEtaText !== null" class="stat__sub">{{ downloadEtaText }}</span>
          </div>
          <div class="bar" style="margin-top: 6px;"><div class="bar__fill" :style="{ width: (downloadProgressPct(activeDownload) ?? 0) + '%' }"></div></div>
          <p v-if="downloadLineText !== null" class="stat__sub" style="margin-top: 4px;">{{ downloadLineText }}</p>
        </div>
      </div>
    </article>
      <section v-if="sparkNodes.length > 0" class="card section-gap" aria-label="Fleet clock caps">
        <div class="card__head">
          <div class="row"><h3>Fleet clock caps</h3><Tip text="applies to every enabled spark node · a cap is a ceiling, not an operating point · 'keep after reboot' installs the boot-time oneshot on each node · a stored cap is re-applied whenever a node comes back online" /></div>
          <span class="mono faint">{{ sparkNodes.length }} spark nodes</span>
        </div>
        <div class="card__body">
          <div class="capsrow">
            <label class="visually-hidden" for="fleetGpuCap">GPU SM clock cap</label>
            <select id="fleetGpuCap" v-model="fleetGpuCap" class="select">
              <option value="">GPU: leave alone</option>
              <option v-for="o in fleetGpuOptions" :key="o.value" :value="o.value">{{ o.label }}</option>
            </select>
            <label class="visually-hidden" for="fleetCpuCap">CPU clock cap</label>
            <select id="fleetCpuCap" v-model="fleetCpuCap" class="select">
              <option value="">CPU: leave alone</option>
              <option v-for="o in fleetCpuOptions" :key="o.value" :value="o.value">{{ o.label }}</option>
            </select>
          </div>
          <div class="capsrow" style="margin-top: 8px;">
            <label class="stat__sub" style="display: flex; gap: 4px; align-items: center; cursor: pointer;">
              <input v-model="fleetPersist" type="checkbox" /> keep after reboot
            </label>
            <button class="btn btn--secondary btn--sm" :disabled="fleetBusy || (fleetGpuCap === '' && fleetCpuCap === '')" @click="applyFleetCaps(false)">Apply to fleet</button>
            <button class="btn btn--ghost btn--sm" :disabled="fleetBusy" @click="applyFleetCaps(true)">Clear fleet</button>
          </div>
          <p v-if="fleetMsg" class="stat__sub" role="status">{{ fleetMsg }}</p>
          <p v-if="fleetError" class="banner banner--warn">{{ fleetError }}</p>
          <div v-if="fleetResults !== null" class="fleet-orows" role="list" aria-label="Per-node apply outcomes" style="margin-top: 8px;">
            <div v-for="r in fleetResults" :key="r.nodeId" class="orow" role="listitem">
              <span class="dot" :class="r.status === 200 ? 'dot--ok' : 'dot--warn'" aria-hidden="true"></span>
              <span class="orow__n">{{ r.name }}</span>
              <span class="orow__d">{{ fleetOutcomeText(r) }}</span>
            </div>
          </div>
        </div>
      </section>
      <section class="card section-gap">
        <div class="card__head"><h3>Telemetry</h3><span class="chip">streaming</span></div>
        <div class="card__body card__body--flush">
          <div ref="feedLog" class="log feedlog">
            <div v-for="(line, i) in feed" :key="`${line.t}-${i}`"><span class="dim">{{ fmtBucket(line.t, "minute") }}</span> {{ line.text }}</div>
            <div v-if="feed.length === 0" class="dim">waiting for events…</div>
          </div>
        </div>
      </section>
    </aside>
  </div>

  <!-- IRI-163 (ADR-0021): RoCE fabric between Sparks (no NAS, no LAN).
       IR-285: below the shell, full-width — the ring diagram wants the width. -->
  <NetworkCard v-if="sparkNodes.length > 1" />

  <!-- IRI-081: fleet update posture vs upstream baseline (informational only) -->
  <!-- IRI-159: the updates table keeps its full-width row (needs ≥640px; the
       card body scrolls horizontally on small screens). -->
  <section class="card section-gap">
    <div class="card__head">
      <h3>Updates</h3>
      <span class="chip">baseline {{ updateBaseline === null ? "unknown" : updateBaseline.source === "live" ? "fresh" : "cached" }}</span>
    </div>
    <div class="card__body card__body--flush">
      <table class="table">
        <thead><tr><th>Node</th><th>Posture</th><th>DGX OS / driver</th><th>Reboot</th></tr></thead>
        <tbody>
          <tr v-for="u in updateRows" :key="u.nodeId">
            <td><span class="dot" :class="u.online ? 'dot--ok' : 'dot--dim'" /> {{ u.name }}</td>
            <td><span class="chip" :class="updatePostureChip(u.posture)">{{ u.posture }}</span></td>
            <td class="mono">{{ u.updates?.dgxOsVersion ?? "—" }} / {{ u.updates?.nvidiaDriverVersion ?? "—" }}</td>
            <td>{{ u.updates?.pendingReboot === true ? "yes" : "no" }}</td>
          </tr>
          <tr v-if="updateRows.length === 0"><td colspan="4" class="dim">no update reports yet</td></tr>
        </tbody>
      </table>
    </div>
  </section>

  <!-- IR-220: v1.1 refresh-note — live status, cadence, fleet draw. -->
  <footer class="refresh-note" aria-label="Refresh status">
    <span class="dot dot--run" aria-hidden="true"></span>
    <span>{{ refreshNoteText }}</span>
  </footer>
</template>

<style scoped>
/* Two-column hero grid (owner decision); collapses under 900px. */
.hero-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--space-3);
}
/* A single serving process spans the full row — no dead column. */
.hero-grid--single {
  grid-template-columns: 1fr;
}
/* IRI-159: the compact hero splits internally — stats 2×2 left, sparkline
   right. Heroes with TTFT/ITL tiles skip the split (heroSplitClass keeps
   plain card__body): six stat tiles need the full card width. */
.hero-split {
  display: grid;
  grid-template-columns: minmax(0, 5fr) minmax(0, 7fr);
  gap: var(--space-4);
  align-items: start;
}
.hero-split .statgrid {
  grid-template-columns: repeat(2, minmax(0, 1fr));
}
.hero-chart {
  min-width: 0;
}
@media (max-width: 1100px) {
  .hero-split {
    grid-template-columns: 1fr;
  }
}
/* Hero heads: long model names truncate, the node label never breaks.
   v1.1 panel head: title 17/600 + mono meta (IR-220). */
.hero__title {
  min-width: 0;
  flex: 0 1 auto;
  font-size: var(--fs-stat);
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
/* One mono meta line carries backend :port · node · workers (IR-127). */
.hero__note {
  margin: 0;
  padding: 0 var(--space-4) var(--space-4);
  font-family: var(--font-mono);
  font-size: var(--fs-data-sm);
  color: var(--ink-3);
}
.hero__meta {
  font-family: var(--font-mono);
  font-size: var(--fs-data-sm);
  color: var(--ink-3);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
  flex: 1 1 auto;
}
.hero__state {
  margin-left: auto;
  flex: none;
}
/* Stale engine (IR-127): the probe stopped answering — data is history.
   Dim the VALUES only; labels/units keep AA contrast. Thread border, distinct
   from the node-card IR-103 offline treatment (error border + strip). */
.card--stale {
  border-color: var(--thread);
}
.card--stale .stat__value,
.card--stale .bar__fill,
.card--stale .barrow .val {
  opacity: 0.75;
}
/* ── Fleet temperatures (IR-129→IR-348): the strip is gone; the page head
   carries the hottest summary and node cards keep their own readings. */
.hot { color: var(--thread-ink); }
/* IR-346: the prefill tile's live "working" state — thread-ink text with a
   pulsing thread dot (the DS's only live/warn colour). */
.stat__value--working { color: var(--thread-ink); }
.stat__value--working::before {
  content: "";
  display: inline-block;
  width: 6px;
  height: 6px;
  margin-right: 6px;
  border-radius: 50%;
  background: var(--thread);
  vertical-align: 2px;
  animation: pulse 2.2s ease-out infinite;
}
@media (prefers-reduced-motion: reduce) {
  .stat__value--working::before { animation: none; }
}
/* IR-345: five visible tiles need a 5-col track — no global statgrid--5. */
.statgrid--5 { grid-template-columns: repeat(5, minmax(0, 1fr)); }
@media (max-width: 1100px) {
  .statgrid--5 { grid-template-columns: repeat(3, minmax(0, 1fr)); }
}
@media (max-width: 720px) {
  .statgrid--5 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
html[data-tier="small"] .statgrid--5 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
/* Page rhythm classes (IR-128): CSS-reachable so the small tier can tighten
   them — inline margins could not be overridden. */
.section-gap { margin: 20px 0 12px; }
.h2-gap { margin: 20px 0 10px; }
/* ── IRI-159: Main + Rail shell ────────────────────────────────────────
   Main column (2fr): serving hero · Nodes 2-col grid · power. Rail (1fr):
   token stats · NAS store · fleet clock caps · telemetry feed — all
   content-sized. The shell stacks at
   ≤1100 (the global statgrid breakpoint) and flattens to one column when
   more than one process is serving (ov-shell--flat). */
.ov-shell {
  display: grid;
  grid-template-columns: minmax(0, 2fr) minmax(0, 1fr);
  gap: var(--space-3);
  align-items: start;
  margin-top: 20px;
}
.maincol,
.rail {
  min-width: 0;
  display: grid;
  gap: 16px;
  align-content: start;
}
/* IR-285: shell children are gap-spaced at every tier — the small-tier
   rhythm rule (html[data-tier="small"] .section-gap) is more specific and
   would otherwise re-add margins inside these grids. */
.rail .section-gap,
.maincol .section-gap,
html[data-tier="small"] .rail .section-gap,
html[data-tier="small"] .maincol .section-gap {
  margin: 0;
}
.maincol .h2-gap,
html[data-tier="small"] .maincol .h2-gap {
  margin: 0;
}
/* TTFT/ITL heroes keep the stacked body — their chart needs the 12px offset
   the split layout carries via the grid gap. */
.card__body:not(.hero-split) .hero-chart {
  margin-top: 12px;
}
.ov-shell--flat {
  grid-template-columns: 1fr;
}
/* Nodes: 2-col at any count; the odd last card spans both columns so
   1–3-node fleets waste nothing (the old cols-3 orphaned the 4th). */
.nodes-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--space-3);
}
.nodes-grid > * {
  min-width: 0;
}
.nodes-grid > :last-child:nth-child(odd) {
  grid-column: 1 / -1;
}
/* Rail clock caps: selects stack above the actions — a 428px rail fits two
   165px selects, not five controls on one line. */
.capsrow {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
/* Rail token tiles: 2-col at rail width, 3-col once the rail is full-width. */
.rail .statgrid--3 {
  grid-template-columns: repeat(2, minmax(0, 1fr));
}
@media (max-width: 1100px) {
  .ov-shell {
    grid-template-columns: 1fr;
  }
  .rail .statgrid--3 {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
}
html[data-tier="small"] .ov-shell {
  grid-template-columns: 1fr;
}
html[data-tier="small"] .nodes-grid {
  grid-template-columns: 1fr;
}
html[data-tier="small"] .nodes-grid > :last-child:nth-child(odd) {
  grid-column: auto;
}
html[data-tier="small"] .rail .statgrid--3 {
  grid-template-columns: repeat(2, minmax(0, 1fr));
}
.powerchart { width: 100%; height: 96px; display: block; margin-top: 6px; }
/* IR-220: labeled power chart (v1.1 idiom) — 44px y column, hairline grid,
   mono uppercase x labels. Percent tops map the 600×90 viewBox onto the box. */
.pwr { display: flex; }
.pwr__plot { position: relative; flex: 1; min-width: 0; }
.pwr__ycol { position: relative; flex: none; width: 44px; }
.pwr__grid { position: absolute; left: 0; right: 0; border-top: 1px solid var(--rule); }
.pwr__y { position: absolute; right: 8px; transform: translateY(-50%);
  font-family: var(--font-mono); font-size: 11px; line-height: 1; color: var(--ink-3); }
.pwr__xrow { position: relative; height: 14px; margin-left: 44px; margin-top: 4px;
  font-family: var(--font-mono); font-size: 11px; letter-spacing: .06em; text-transform: uppercase; color: var(--ink-3); }
.pwr__xrow > span { position: absolute; left: 0; top: 0; }
.pwr__xrow > .pwr__now { left: auto; right: 0; }
.feedlog { border: 0; border-radius: 0 0 var(--radius) var(--radius); min-height: 120px; max-height: 220px; }
/* ── IR-128: width tiers. The tier store (src/tiers.ts) mirrors small ≤900 /
   medium 901–1440 / full >1440 onto <html data-tier>; 900 matches the old
   .hero-grid media collapse. ── */
html[data-tier="small"] .hero-grid {
  grid-template-columns: 1fr;
}
/* Small tier: compact reflow. 12px page gutters live in iroiri.css; real
   44px tap targets are preserved (the 34px compromise applied only to the old
   seg buttons, never to the select or the CTA). */
html[data-tier="small"] .section-gap { margin: 12px 0; }
html[data-tier="small"] .h2-gap { margin: 12px 0 8px; }
html[data-tier="small"] .pagehead { flex-direction: row; align-items: baseline; flex-wrap: wrap; gap: 6px 10px; margin-bottom: var(--space-3); }
html[data-tier="small"] .pagehead h1 { font-size: 18px; }
html[data-tier="small"] .pagehead p { font-size: 11.5px; margin: 0; width: 100%; order: 3; }
html[data-tier="small"] .pagehead > .row { width: 100%; }
html[data-tier="small"] .btn { min-height: 44px; padding: 0 12px; font-size: 12px; }
html[data-tier="small"] .card__head { padding: 7px 10px; }
html[data-tier="small"] .card__body { padding: 9px 10px; }
html[data-tier="small"] h2 { font-size: 15px; }
html[data-tier="small"] h3 { font-size: 14px; }
/* The meta must not squeeze the title to nothing; the head row wraps instead. */
html[data-tier="small"] .hero__title { font-size: 15px; min-width: 8ch; }
html[data-tier="small"] .hero__meta { font-size: 10.5px; flex: none; }
html[data-tier="small"] .card__head .row { flex-wrap: wrap; }
html[data-tier="small"] .statgrid { gap: 7px 10px; }
html[data-tier="small"] .statgrid,
html[data-tier="small"] .statgrid--3,
html[data-tier="small"] .statgrid--4,
html[data-tier="small"] .statgrid--6 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
html[data-tier="small"] .stat__label { font-size: 10px; letter-spacing: 0.07em; }
html[data-tier="small"] .stat__value { font-size: 15px; line-height: 1.15; }
html[data-tier="small"] .stat__sub { font-size: 10px; }
html[data-tier="small"] .statgrid .stat__sub { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
html[data-tier="small"] .bar { height: 5px; }
html[data-tier="small"] .powerchart { height: 64px; }
html[data-tier="small"] .barrow { font-size: 11px; grid-template-columns: 46px minmax(0, 1fr) auto; gap: 8px; }
html[data-tier="small"] .barrow + .barrow { margin-top: 6px; }
html[data-tier="small"] .log { font-size: 11px; line-height: 1.5; padding: 8px 10px; }
html[data-tier="small"] .feedlog { min-height: 96px; max-height: 118px; }
/* IR-198: per-node fleet cap outcomes as touch-legible rows (was title-only chips). */
.orow { display: flex; align-items: baseline; gap: 8px; font-family: var(--font-mono); font-size: 12px; padding: 7px 0; border-bottom: 1px solid var(--border); }
.orow:last-child { border-bottom: 0; }
.orow__n { flex: none; }
.orow__d { color: var(--muted); min-width: 0; overflow-wrap: anywhere; }
</style>
