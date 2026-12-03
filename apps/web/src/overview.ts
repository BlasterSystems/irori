import { DEFAULT_BASE_OVERHEAD_W, GB10_SYSTEM_ENVELOPE_W, type AnalyticsPoint, type AnalyticsSeries, type HardwareSnapshot, type LlmLivePort, type LlmPortSnapshot, type SseEvent, type UsageLiveResponse, type UsageRange } from "@irori/core";
import { jobLabel } from "./jobs";
import type { LlmHistoryPoint } from "./api";
import { fmtBucket, lensChart, type LensChart } from "./analytics";

/**
 * Pure view models for the Overview landing page (IRI-013) — DOM-free like
 * card-data/llm-data so it is unit-testable in the node env.
 */

// ─── head hero ──────────────────────────────────────────────────────────────

export interface HeroData {
  port: number;
  backend: string;
  model: string | null;
  decodeTps: number | null;
  prefillTps: number | null;
  queueRunning: number | null;
  queueWaiting: number | null;
  kvCachePct: number | null;
  ttftP95Ms: number | null;
  /** Engine summary mean; p95 stays null for summary-only engines. */
  ttftMeanMs?: number | null;
  e2eP95Ms: number | null;
  itlP95Ms: number | null;
  /** "gate" when the queue gauges are the front-end gate, not the scheduler. */
  queueSource?: string | null;
  /** Engine wait mean from request_queue_seconds (slot/earlier turn). */
  queueWaitMs?: number | null;
  /** cached / prompt for the current probe pass; null when counters absent. */
  cacheHitPct: number | null;
  /** Published concurrency ceiling (SGLang max_running_requests, Q27 slots);
   *  null when the engine does not publish one — never inferred. */
  queueCapacity?: number | null;
  /** Engine TPOT mean (dsgb10 request_time_per_output_token_seconds); null
   *  when the engine publishes no per-token latency summary. */
  tpotMeanMs?: number | null;
}

/** Live per-node draw (IR-224 S6): GPU + CPU package + base overhead, clamped
 *  to the GB10 envelope — the same math as the server power analytics. Null
 *  when the snapshot reports nothing readable (gpu and cpu both 0/absent):
 *  the now-surfaces must never average stale range buckets. */
export function snapshotNodeWatts(snap: HardwareSnapshot): number | null {
  const gpu = (snap.gpus ?? []).reduce((a, g) => a + (g.powerW ?? 0), 0);
  const cpu = snap.cpu?.packagePowerW ?? 0;
  if (gpu === 0 && cpu === 0) return null;
  return Math.min(gpu + cpu + DEFAULT_BASE_OVERHEAD_W, GB10_SYSTEM_ENVELOPE_W);
}

/** The port the hero speaks about: serving ports first, busiest decode wins;
 *  falls back to the first detected, then the first port at all. */
export function pickPrimaryPort(ports: LlmPortSnapshot[] | null | undefined): LlmPortSnapshot | null {
  if (ports === null || ports === undefined || ports.length === 0) return null;
  const serving = ports.filter((p) => p.detected && p.decodeTps !== null);
  const pool = serving.length > 0 ? serving : ports.filter((p) => p.detected);
  const ranked = (pool.length > 0 ? pool : ports).slice().sort((a, b) => (b.decodeTps ?? -1) - (a.decodeTps ?? -1));
  return ranked[0] ?? null;
}

/** Hero stats for a single port snapshot (per-serving-process cards). */
export function heroDataForPort(p: LlmPortSnapshot): HeroData {
  const tokens = p.tokens ?? null;
  const cacheHitPct =
    tokens !== null && tokens.prompt !== null && tokens.prompt > 0 && tokens.cached !== null
      ? (tokens.cached / tokens.prompt) * 100
      : null;
  const meta = p.engineMeta ?? null;
  return {
    port: p.port,
    backend: p.backend,
    model: p.model,
    decodeTps: p.decodeTps,
    prefillTps: p.prefillTps,
    queueRunning: p.queueRunning,
    queueWaiting: p.queueWaiting,
    kvCachePct: p.kvCachePct,
    ttftP95Ms: p.ttftP95Ms,
    ttftMeanMs: p.ttftMeanMs,
    e2eP95Ms: p.e2eP95Ms,
    itlP95Ms: p.itlP95Ms,
    queueSource: meta !== null && meta.queueSource === "gate" ? "gate" : null,
    queueWaitMs: meta !== null && typeof meta.queueWaitMs === "number" ? meta.queueWaitMs : null,
    queueCapacity:
      meta !== null && typeof meta.maxRunningRequests === "number" && meta.maxRunningRequests > 0
        ? meta.maxRunningRequests
        : meta !== null && typeof meta.slotsTotal === "number" && meta.slotsTotal > 0
          ? meta.slotsTotal
          : null,
    tpotMeanMs: meta !== null && typeof meta.tpotMs === "number" ? meta.tpotMs : null,
    cacheHitPct,
  };
}

// ─── IR-320: engines that publish no metrics ────────────────────────────────

/** True when the probe read any engine metric for the port. An engine with
 *  no metrics endpoint (detected only as OpenAI-compatible) keeps every one
 *  null for as long as it serves; an idle engine with metrics reports zeros. */
export function engineReportsMetrics(h: HeroData): boolean {
  return (
    h.decodeTps !== null ||
    h.prefillTps !== null ||
    h.queueRunning !== null ||
    h.queueWaiting !== null ||
    h.kvCachePct !== null ||
    h.ttftP95Ms !== null ||
    (h.ttftMeanMs ?? null) !== null ||
    h.e2eP95Ms !== null ||
    h.itlP95Ms !== null ||
    (h.tpotMeanMs ?? null) !== null ||
    h.cacheHitPct !== null
  );
}

export interface HeroStateView {
  cls: string;
  dot: string;
  label: string;
}

/**
 * The only chip a hero may render (IR-127): OFFLINE when the probe went
 * stale, "starting" while the owning setup starts or its engine is not yet
 * detected (weights loading). Null otherwise: a detected engine is serving
 * whether or not it publishes metrics. `setupStatus` is null for an engine
 * no setup owns, which is a hero only once detected.
 */
export function heroStateView(s: { stale: boolean; setupStatus: string | null; detected: boolean; ringLent?: boolean }): HeroStateView | null {
  if (s.stale) return { cls: "chip--warn", dot: "dot--warn", label: "OFFLINE" };
  if (s.setupStatus === "starting" || !s.detected) return { cls: "", dot: "dot--run", label: "starting" };
  // IR-328: dsgb10 lent its ring to a development job — a real serving state
  // (requests queue up to the hold limit), not a probe failure.
  if (s.ringLent === true) return { cls: "chip--warn", dot: "dot--warn", label: "ring lent" };
  return null;
}

/**
 * IR-339: does a setup's hero cover its (head, port) probe? A starting or
 * running setup always does. So does any setup the agent names as the
 * launcher of the engine answering there (ADR-0028 §4): its row status can
 * lag (or read "stopped" after a model-id mismatch on an older hub) and the
 * engine must never read as unmanaged.
 */
export function setupCoversPort(
  setup: { id: string; status: string },
  snap: { detected: boolean; origin?: string | null; originSetupId?: string | null } | null,
): boolean {
  if (setup.status === "running" || setup.status === "starting") return true;
  return snap !== null && snap.detected && snap.origin === "irori" && snap.originSetupId === setup.id;
}

/**
 * IR-339 (review F2): the setups that get a hero, one per (head, port). Live
 * rows (running/starting) claim their port first; a non-live row the agent
 * names as launcher gets the card only when no live row covers that port
 * (e.g. a sibling started inside a stop's grace while the probe still names
 * the stopped one) — never two cards for one engine.
 */
export function setupHeroRows<S extends { id: string; status: string; headNodeId: string; port: number }, P>(
  setups: readonly S[],
  snapFor: (setup: S) => (P & { detected: boolean; origin?: string | null; originSetupId?: string | null }) | null,
): Array<{ setup: S; snap: (P & { detected: boolean; origin?: string | null; originSetupId?: string | null }) | null }> {
  const live = (s: S): boolean => s.status === "running" || s.status === "starting";
  const ordered = [...setups.filter(live), ...setups.filter((s) => !live(s))];
  const covered = new Set<string>();
  const out: Array<{ setup: S; snap: ReturnType<typeof snapFor> }> = [];
  for (const setup of ordered) {
    const snap = snapFor(setup);
    if (!setupCoversPort(setup, snap)) continue;
    const key = `${setup.headNodeId}:${setup.port}`;
    if (!live(setup) && covered.has(key)) continue;
    covered.add(key);
    out.push({ setup, snap });
  }
  return out;
}

/** IR-328: the dsgb10 ring-lent flag from a port snapshot's engineMeta. */
export function ringLentFromMeta(meta: Record<string, unknown> | null | undefined): boolean {
  return meta?.ringLent === true;
}

/** The backend word in the hero meta line. The probe's last detection step
 *  names any OpenAI-compatible server "vllm"; a real vLLM always reports
 *  gauges, so a detected "vllm" with no metrics is that fallback and is
 *  named for what is known. "" when nothing is known yet. `engineMetrics`
 *  is the probe's own reading (IR-321: captured values never count). */
export function heroBackendLabel(backend: string, detected: boolean, engineMetrics: boolean): string {
  if (backend === "unknown") return "";
  if (backend === "vllm" && detected && !engineMetrics) return "openai-compatible";
  return backend;
}

/** One line on the card for a detected engine that publishes no metrics, so
 *  the empty tiles read as "not available" rather than "still loading". */
export function heroMetricsNote(s: { stale: boolean; detected: boolean; engineMetrics: boolean; source?: HeroSource }): string | null {
  if (s.stale || !s.detected || s.engineMetrics) return null;
  if (s.source === "live") return `no engine metrics · live from captured requests · ${HERO_CAPTURED_WINDOW_S} s window`;
  if (s.source === "captured") return `no engine metrics · decode and TTFT from captured requests · ${HERO_CAPTURED_WINDOW_S} s window`;
  return "no engine metrics";
}

// ─── IR-321/324: captured requests stand in for missing engine metrics ──────

/** IR-324: the hero's live window — short enough to read as "now". */
export const HERO_CAPTURED_WINDOW_S = 60;

/** Captured-request figures a metrics-less hero can show, for the model they
 *  were fetched for. */
export interface CapturedHero {
  model: string | null;
  requests: number;
  /** Requests that carried TTFT — the percentile denominator. */
  timedRequests: number;
  windowSec: number;
  fetchedAtMs: number;
  /** Token-weighted mean of per-request decode rates. */
  decodeTpsPerStream: number | null;
  /** Σ completion tokens / window — the endpoint's aggregate rate. */
  decodeTpsTotal: number | null;
  ttftP50Ms: number | null;
  ttftP95Ms: number | null;
}

/** IR-324: one `/usage/live` response → the hero's stand-in figures. */
export function capturedHeroFromLive(res: UsageLiveResponse, model: string | null, fetchedAtMs: number): CapturedHero {
  return {
    model,
    requests: res.requests,
    timedRequests: res.timedRequests,
    windowSec: res.windowSec,
    fetchedAtMs,
    decodeTpsPerStream: res.decodeTpsPerStream,
    decodeTpsTotal: res.decodeTpsTotal,
    ttftP50Ms: res.ttftP50Ms,
    ttftP95Ms: res.ttftP95Ms,
  };
}

/** The usage API's ranges are coarser than the Overview's: each Overview
 *  range maps to the narrowest usage range that covers it. */
export function capturedUsageRange(r: OverviewRange): UsageRange {
  switch (r) {
    case "30m":
    case "1h":
      return "1h";
    case "4h":
    case "24h":
      return "24h";
    case "7d":
      return "7d";
    case "30d":
      return "30d";
  }
}

/** Label of a usage range in the Overview's words (7d is "week"). */
export function capturedRangeLabel(r: UsageRange): string {
  return OVERVIEW_RANGES.find((o) => o.value === r)?.label ?? r;
}

/** Decode and TTFT from captured requests for an engine that reports no
 *  metrics of its own. Returned untouched when the engine has metrics (the
 *  probe always wins; the sources are never mixed), when the figures belong
 *  to another model (the engine swapped models), or when the captured
 *  requests carry neither figure. The Decode tile's primary value is the
 *  endpoint's aggregate rate in every source (IR-327); the per-stream mean
 *  rides the sub-label. */
export function heroWithCaptured(h: HeroData, c: CapturedHero | null): HeroData {
  if (engineReportsMetrics(h) || c === null || c.requests === 0) return h;
  if (c.model !== h.model) return h;
  const decode = c.decodeTpsTotal ?? c.decodeTpsPerStream;
  if (decode === null && c.ttftP95Ms === null) return h;
  return { ...h, decodeTps: decode, ttftP95Ms: c.ttftP95Ms };
}

/** IR-324: Decode tile sub-label for captured values: window, sample size
 *  and age once it is old enough to matter. */
export function capturedSubLabel(c: CapturedHero, nowMs: number): string {
  const ageS = Math.max(0, Math.round((nowMs - c.fetchedAtMs) / 1000));
  const age = ageS >= 15 ? ` · ${ageS} s ago` : "";
  return `captured · ${c.windowSec} s · ${c.requests} req${age}`;
}

/** IR-324: TTFT tile sub-label — both percentiles and the sample size. */
export function capturedTtftSub(c: CapturedHero): string | null {
  if (c.ttftP50Ms === null && c.ttftP95Ms === null) return null;
  const parts: string[] = [];
  if (c.ttftP50Ms !== null) parts.push(`p50 ${Math.round(c.ttftP50Ms)} ms`);
  if (c.ttftP95Ms !== null) parts.push(`p95 ${Math.round(c.ttftP95Ms)} ms`);
  parts.push(`n ${c.timedRequests}`);
  return parts.join(" · ");
}

/** IR-324: usage-SSE refreshes are throttled — at most one per `minMs`. */
export function capturedRefreshDue(lastMs: number, nowMs: number, minMs = 2000): boolean {
  return nowMs - lastMs >= minMs;
}

// ─── IR-327: hero tile view model ───────────────────────────────────────────

/** Where the hero's figures come from, in precedence order. */
export type HeroSource = "engine" | "live" | "captured" | "none";

/** One hero's tile values and sub-labels. Nulls render as "—"; sub-labels
 *  name the source and window so a value never reads as engine truth when
 *  it is an estimate. */
export interface HeroTiles {
  source: HeroSource;
  decode: number | null;
  decodeSub: string | null;
  prefill: number | null;
  prefillSub: string | null;
  /** True when the source reports in-flight work but publishes no prefill
   *  rate — the tile renders "working" instead of an empty value. */
  prefillBusy: boolean;
  /** null → the tile renders "—" (no data), never a guessed zero. */
  queue: string | null;
  queueSub: string;
  kvPct: number | null;
  ttft: number | null;
  /** "TTFT p95" or "TTFT mean" — the tile never mixes the two semantics. */
  ttftLabel: string;
  ttftSub: string | null;
  showTtft: boolean;
  itl: number | null;
  /** "ITL p95" when a histogram exists, "TPOT mean" for summary-only engines
   *  — the per-token latency tile never mixes the two statistics. */
  latencyLabel: string;
  showItl: boolean;
}

export interface HeroTilesInput {
  /** The final hero (captured values already folded in). */
  hero: HeroData;
  /** The probe's own reading — captured values never count (IR-321). */
  engineMetrics: boolean;
  live: LlmLivePort | null;
  captured: CapturedHero | null;
  peak: { granularity: string; peak: number; windowLabel?: string } | null;
  nowMs: number;
}

/** True when the live block has anything to say (an all-null block from an
 *  idle proxy is not a source). */
function liveHasData(live: LlmLivePort): boolean {
  return (
    live.inFlight > 0 ||
    live.requests > 0 ||
    live.decodeTpsTotal !== null ||
    live.ttftP95Ms !== null ||
    live.prefillTps !== null
  );
}

/** The hero's tiles for every source. Engine metrics always win; the live
 *  proxy block is next; captured history is the fallback. Sources are never
 *  mixed inside one tile. */
export function heroTiles(input: HeroTilesInput): HeroTiles {
  const { hero, engineMetrics, live, captured, peak, nowMs } = input;
  const source: HeroSource = engineMetrics
    ? "engine"
    : live !== null && liveHasData(live)
      ? "live"
      : captured !== null && captured.requests > 0
        ? "captured"
        : "none";

  let decode: number | null = null;
  let decodeSub: string | null = null;
  let prefill: number | null = null;
  let prefillSub: string | null = null;
  let prefillBusy = false;
  let queue: string | null = null;
  let queueSub = "queue";
  let kvPct: number | null = null;
  let ttft: number | null = null;
  let ttftLabel = "TTFT p95";
  let ttftSub: string | null = null;
  let itl: number | null = null;
  let latencyLabel = "ITL";

  if (source === "engine") {
    decode = hero.decodeTps;
    decodeSub = peak !== null ? peakSubLabel(peak.granularity, peak.peak, peak.windowLabel) : null;
    prefill = hero.prefillTps;
    prefillBusy = (hero.queueRunning ?? 0) > 0;
    prefillSub = hero.cacheHitPct !== null ? `cache hit ${Math.round(hero.cacheHitPct)}%` : null;
    if (hero.queueRunning !== null) {
      queue = queueValue(hero, Math.round(hero.queueRunning));
      queueSub = queueSubLabel(hero);
    }
    kvPct = hero.kvCachePct;
    const ttftP95 = hero.ttftP95Ms;
    const ttftMean = hero.ttftMeanMs ?? null;
    ttft = ttftP95 ?? ttftMean;
    ttftLabel = ttftP95 !== null ? "TTFT p95" : ttftMean !== null ? "TTFT mean" : "TTFT";
    ttftSub =
      hero.e2eP95Ms !== null
        ? `E2E ${Math.round(hero.e2eP95Ms)} ms`
        : ttftP95 === null && ttftMean !== null
          ? "mean · engine"
          : null;
    const itlP95 = hero.itlP95Ms;
    const tpotMean = hero.tpotMeanMs ?? null;
    itl = itlP95 ?? tpotMean;
    latencyLabel = itlP95 !== null ? "ITL p95" : tpotMean !== null ? "TPOT mean" : "ITL";
  } else if (source === "live") {
    // Aggregate endpoint rate primary (the probe's own semantics); the
    // per-stream mean and the observed lane count ride the sub-label.
    decode = live!.decodeTpsTotal;
    const parts: string[] = [`${live!.inFlight} in flight`];
    if (live!.decodeTpsPerStream !== null) parts.push(`${Math.round(live!.decodeTpsPerStream)} per stream`);
    decodeSub = parts.join(" · ");
    prefill = live!.prefillTps;
    prefillSub = live!.prefillTps !== null ? `est · ${live!.prefillRequests} req` : null;
    prefillBusy = live!.inFlight > 0;
    queue = String(live!.inFlight);
    queueSub = "in flight";
    ttft = live!.ttftP95Ms;
    if (live!.ttftP50Ms !== null || live!.ttftP95Ms !== null) {
      const t: string[] = [];
      if (live!.ttftP50Ms !== null) t.push(`p50 ${Math.round(live!.ttftP50Ms)} ms`);
      if (live!.ttftP95Ms !== null) t.push(`p95 ${Math.round(live!.ttftP95Ms)} ms`);
      t.push(`n ${live!.timedRequests}`);
      ttftSub = t.join(" · ");
    }
  } else if (source === "captured") {
    decode = hero.decodeTps; // the aggregate rate folded in by heroWithCaptured
    decodeSub = captured !== null ? capturedSubLabel(captured, nowMs) : null;
    ttft = hero.ttftP95Ms;
    ttftSub = captured !== null ? capturedTtftSub(captured) : null;
    prefillBusy = (captured?.requests ?? 0) > 0;
  }
  return {
    source,
    decode,
    decodeSub,
    prefill,
    prefillSub,
    prefillBusy,
    queue,
    queueSub,
    kvPct,
    ttft,
    ttftLabel,
    ttftSub,
    showTtft: ttft !== null || (source === "engine" && hero.e2eP95Ms !== null),
    itl,
    latencyLabel,
    showItl: source === "engine" && itl !== null,
  };
}

/** IR-344/350: the queue value is the running count; the capacity suffix
 *  (`3 / 8`) only appears when the engine publishes a ceiling. Callers gate
 *  on `queueRunning !== null` — a waiting-only reading hides the tile. */
function queueValue(h: HeroData, running: number): string {
  const capacity = h.queueCapacity ?? null;
  return capacity !== null ? `${running} / ${capacity}` : String(running);
}

/** IR-344: the sub-label names the value. Waiting is only called out when
 *  there is one (`0 waiting` is noise); gate and wait ride along. */
function queueSubLabel(h: HeroData): string {
  const parts: string[] = [];
  const waiting = h.queueWaiting !== null ? Math.round(h.queueWaiting) : null;
  if (waiting !== null && waiting > 0) {
    parts.push(`${waiting} waiting`);
    const capacity = h.queueCapacity ?? null;
    if (capacity !== null && h.queueRunning !== null) {
      parts.push(`${Math.max(0, capacity - Math.round(h.queueRunning))} slots free`);
    }
  } else {
    parts.push("running");
  }
  if (h.queueSource === "gate") parts.push("gate");
  if (typeof h.queueWaitMs === "number" && h.queueWaitMs > 0) {
    parts.push(`wait ${Math.round(h.queueWaitMs)} ms`);
  }
  return parts.join(" · ");
}

/** Highest decode tok/s in the window (the hero's "peak" sub-label). */
export function peakDecode(points: LlmHistoryPoint[]): number | null {
  const values = points.map((p) => p.decodeTps).filter((v): v is number => v !== null);
  return values.length === 0 ? null : Math.max(...values);
}

/** IR-235: the hero peak sub-label names the bucket granularity the peak was
 *  computed over — an hour-bucket "peak" is a bucket average, never the
 *  instant hero value, so a bare "peak N" reads as a contradiction. IR-335:
 *  the 30 m ring tier names its window too. IR-341: the live tier passes the
 *  ring's actual coverage label (`last 6m`) instead of the tier's. IR-343:
 *  the value carries its unit and every window is one compact token. */
export function peakSubLabel(granularity: string, peak: number, word?: string): string {
  const w =
    word ?? (granularity === "30m" ? "30m" : granularity === "minute" ? "1m" : granularity === "day" ? "1d" : "1h");
  return `peak ${Math.round(peak)} tok/s · ${w}`;
}

/** IR-341: the live tier's window label — the ring's actual coverage, not the
 *  selected tier. A hub that just started holds less than 30 m of 2 s ring,
 *  and the chart must not claim a window it does not show. Full coverage
 *  (within one 2 s sample of the window) keeps the tier label. IR-343: the
 *  label is one compact token (`last 6m`, never `last 6 m`). */
export function coverageLabel(points: Array<{ t: number }>, windowMs: number): string {
  const covered = Math.max(0, (points[points.length - 1]?.t ?? 0) - (points[0]?.t ?? 0));
  if (covered >= windowMs - 2_000) return `last ${Math.round(windowMs / 60_000)}m`;
  return `last ${Math.max(1, Math.ceil(covered / 60_000))}m`;
}

/** AnalyticsPoint with every lens key nulled except the given patch — the
 *  hero chart reuses lensChart geometry over llm-history buckets. */
function heroPoint(t: number, patch: Partial<AnalyticsPoint>): AnalyticsPoint {
  return {
    t,
    coverage: null,
    usedBytes: null,
    totalBytes: null,
    gpuUsedBytes: null,
    decodeTps: null,
    prefillTps: null,
    watts: null,
    gpuW: null,
    cpuW: null,
    baseW: null,
    gpuMin: null,
    gpuMax: null,
    gpuAvg: null,
    cpuMin: null,
    cpuMax: null,
    cpuAvg: null,
    throttled: null,
    generated: null,
    prompt: null,
    cached: null,
    ...patch,
  };
}

/** Decode+prefill chart for one port's history over `label` (per-series
 *  scales, two lines — a quiet prefill stays legible next to spiky decode).
 *  IR-340: every tier uses this policy — IR-331's shared-scale override on
 *  the ring tier is deleted, so decode stays visible whatever prefill does. */
export function heroSpark(
  points: LlmHistoryPoint[],
  label: string,
  width = 600,
  height = 130,
): LensChart {
  return lensChart(
    [
      { key: "decode", label: `decode ${label}`, points: points.map((p) => heroPoint(p.t, { decodeTps: p.decodeTps })) },
      { key: "prefill", label: `prefill ${label}`, points: points.map((p) => heroPoint(p.t, { prefillTps: p.prefillTps })) },
    ],
    "decodeTps",
    width,
    height,
    { valueKeys: ["decodeTps", "prefillTps"], floorZero: true, perSeriesScale: true },
  );
}

// ─── power card ─────────────────────────────────────────────────────────────

export interface PowerNode {
  key: string;
  label: string;
  watts: number | null;
  coverage: number | null;
}

export interface PowerData {
  nodes: PowerNode[];
  /** Sum of the per-node latest estimates; null when nothing is readable. */
  fleetNow: number | null;
  /** Mean of the latest per-node coverages; null when none report. */
  coverage: number | null;
}

/** Latest readable watts per node series (scans back over null buckets). */
export function computePower(series: AnalyticsSeries[]): PowerData {
  const nodes: PowerNode[] = series.map((s) => {
    for (let i = s.points.length - 1; i >= 0; i--) {
      const p = s.points[i]!;
      if (p.watts !== null) return { key: s.key, label: s.label, watts: p.watts, coverage: p.coverage };
    }
    return { key: s.key, label: s.label, watts: null, coverage: null };
  });
  const watts = nodes.map((n) => n.watts).filter((w): w is number => w !== null);
  const coverages = nodes.map((n) => n.coverage).filter((c): c is number => c !== null);
  return {
    nodes,
    fleetNow: watts.length === 0 ? null : watts.reduce((a, b) => a + b, 0),
    coverage: coverages.length === 0 ? null : coverages.reduce((a, b) => a + b, 0) / coverages.length,
  };
}

// ─── range filter + fleet aggregation (IRI-025) ────────────────────────────

/** Overview chart range filter: wire values valid for BOTH the history and
 *  the analytics APIs; week/month label the existing 7d/30d. */
export const OVERVIEW_RANGES = [
  { value: "30m", label: "30m" },
  { value: "1h", label: "1h" },
  { value: "4h", label: "4h" },
  { value: "24h", label: "24h" },
  { value: "7d", label: "week" },
  { value: "30d", label: "month" },
] as const;
export type OverviewRange = (typeof OVERVIEW_RANGES)[number]["value"];

/** IR-335: the chart window in words, for the hero chart's aria-label and
 *  source line ("last 30m", "last 24h", "last week" — the menu's week and
 *  month are the 7d/30d history ranges). IR-343: one compact window token
 *  in hero chrome, never a spaced `30 m` fragment. */
export function rangeWindowLabel(r: OverviewRange): string {
  switch (r) {
    case "30m":
      return "last 30m";
    case "1h":
      return "last 1h";
    case "4h":
      return "last 4h";
    case "24h":
      return "last 24h";
    case "7d":
      return "last week";
    case "30d":
      return "last month";
  }
}

/** IR-335: the hero chart's source line — source and window named per
 *  ADR-0029. The 30 m ring tier is fixed engine/2 s samples; bucket tiers
 *  name the probe bucket resolution; the captured aggregate names its
 *  window and source (its bucket size is the usage API's, not the probe's).
 *  IR-341: the live tier names the ring's actual coverage when it is younger
 *  than the window (`last 6 m`); full coverage keeps the tier label. */
export function heroChartSourceLine(
  kind: "live" | "history",
  source: "engine" | "captured",
  range: OverviewRange,
  granularity: string,
  windowLabel?: string,
): string {
  if (kind === "live") return `tok/s · ${windowLabel ?? "last 30m"} · engine · 2 s samples`;
  const windowRangeLabel = rangeWindowLabel(range);
  if (source === "captured") return `tok/s · ${windowRangeLabel} · captured`;
  const samples = granularity === "minute" ? "1m samples" : granularity === "day" ? "1d samples" : "1h samples";
  return `tok/s · ${windowRangeLabel} · engine · ${samples}`;
}

/** Bucket duration for an analytics granularity. */
export function granularityMs(g: "minute" | "hour" | "day"): number {
  return g === "minute" ? 60_000 : g === "hour" ? 3_600_000 : 86_400_000;
}

export interface FleetPowerPoint { t: number; w: number | null }

/** Sums the spark nodes' watts per bucket (the NAS has no power telemetry). */
export function fleetPowerSeries(series: AnalyticsSeries[], sparkIds: Set<string>): FleetPowerPoint[] {
  const times = new Set<number>();
  for (const s of series) {
    if (!sparkIds.has(s.key)) continue;
    for (const p of s.points) times.add(p.t);
  }
  const out: FleetPowerPoint[] = [];
  for (const t of [...times].sort((a, b) => a - b)) {
    let w: number | null = null;
    for (const s of series) {
      if (!sparkIds.has(s.key)) continue;
      const p = s.points.find((x) => x.t === t);
      if (p !== undefined && typeof p.watts === "number") w = (w ?? 0) + p.watts;
    }
    out.push({ t, w });
  }
  return out;
}

/** kWh over the window: Σ(watts × bucket duration). */
export function fleetEnergyKwh(points: FleetPowerPoint[], bucketMs: number): number | null {
  let wh = 0;
  let any = false;
  for (const p of points) {
    if (p.w === null) continue;
    any = true;
    wh += (p.w * bucketMs) / 3_600_000;
  }
  return any ? wh / 1000 : null;
}

export interface PowerBar { t: number; endT: number; w: number; wh: number; pct: number }

/** Bins the fleet series into ≤ `target` bars (null buckets skipped). `bucketMs`
 *  is the analytics bucket duration behind each point: per-bar energy (Wh) and
 *  the covered span [t, endT) derive from it (IR-97). */
export function binFleetPower(points: FleetPowerPoint[], bucketMs: number, target = 36): { bars: PowerBar[]; avgW: number | null } {
  const filled = points.filter((p): p is FleetPowerPoint & { w: number } => p.w !== null);
  if (filled.length === 0) return { bars: [], avgW: null };
  const group = Math.max(1, Math.ceil(filled.length / target));
  const bars: PowerBar[] = [];
  for (let i = 0; i < filled.length; i += group) {
    const slice = filled.slice(i, i + group);
    const w = slice.reduce((a, b) => a + b.w, 0) / slice.length;
    const wh = slice.reduce((a, b) => a + (b.w * bucketMs) / 3_600_000, 0);
    bars.push({ t: slice[0]!.t, endT: slice[slice.length - 1]!.t + bucketMs, w, wh, pct: Math.min(100, (w / GB10_SYSTEM_ENVELOPE_W) * 100) });
  }
  const avgW = filled.reduce((a, b) => a + b.w, 0) / filled.length;
  return { bars, avgW };
}

/** Energy label: "3.1 Wh" below a kWh, "1.49 kWh" style above (matches the ENERGY stat). */
export function fmtEnergy(wh: number): string {
  if (wh >= 1000) return `${(wh / 1000).toFixed(2)} kWh`;
  if (wh >= 10) return `${Math.round(wh)} Wh`;
  return `${Math.round(wh * 10) / 10} Wh`;
}

/** Hover slot label for a power bar: "14:32 – 14:33" (minute bins),
 *  "Oct 20 14:00 – 15:00" (hour), "Oct 20" or "Oct 20 – Oct 22" (day). */
export function powerBarSlot(bar: PowerBar, granularity: "minute" | "hour" | "day"): string {
  const start = fmtBucket(bar.t, granularity);
  if (granularity === "minute") return `${start} – ${fmtBucket(bar.endT, "minute")}`;
  if (granularity === "hour") {
    const end = new Date(bar.endT);
    const endHM = `${String(end.getHours()).padStart(2, "0")}:${String(end.getMinutes()).padStart(2, "0")}`;
    return `${start} – ${endHM}`;
  }
  const endDay = fmtBucket(bar.endT - 1, "day"); // inclusive last covered day
  return endDay === start ? start : `${start} – ${endDay}`;
}

export interface TokenTotals { input: number; cached: number; generated: number }

/** Sums the spark nodes' token ledger points over the window. */
export function tokenTotals(series: AnalyticsSeries[], sparkIds: Set<string>): TokenTotals {
  let input = 0;
  let cached = 0;
  let generated = 0;
  for (const s of series) {
    if (!sparkIds.has(s.key)) continue;
    for (const p of s.points) {
      input += p.prompt ?? 0;
      cached += p.cached ?? 0;
      generated += p.generated ?? 0;
    }
  }
  return { input, cached, generated };
}

// ─── NAS store card ─────────────────────────────────────────────────────────

export interface NasData {
  /** null when the models fetch failed — render "—" rather than 0. */
  modelCount: number | null;
  newestAddedAt: string | null;
  storeUsedBytes: number | null;
  storeTotalBytes: number | null;
  storePct: number | null;
}

export function computeNasData(
  modelsTotal: number | null,
  newestAddedAt: string | null,
  snapshot: HardwareSnapshot | null | undefined,
): NasData {
  let storeUsedBytes: number | null = null;
  let storeTotalBytes: number | null = null;
  for (const s of snapshot?.storage ?? []) {
    if (s.totalBytes <= 0) continue;
    if (storeTotalBytes === null || s.totalBytes > storeTotalBytes) {
      storeTotalBytes = s.totalBytes;
      storeUsedBytes = s.usedBytes;
    }
  }
  return {
    modelCount: modelsTotal,
    newestAddedAt,
    storeUsedBytes,
    storeTotalBytes,
    storePct: storeUsedBytes !== null && storeTotalBytes !== null && storeTotalBytes > 0 ? (storeUsedBytes / storeTotalBytes) * 100 : null,
  };
}

/** "5m ago" / "2h ago" / "3d ago"; null input → null. */
export function relativeTime(iso: string | null, nowMs: number): string | null {
  if (iso === null) return null;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  const s = Math.max(0, Math.round((nowMs - t) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

// ─── fleet temperatures (IR-129) ────────────────────────────────────────────

/** Warn threshold (°C) for the fleet-temperature surfaces. */
export const TEMP_WARN_C = 70;

export interface FleetTempItem {
  id: string;
  name: string;
  /** Hottest GPU package temp; null when the node reports no sensor. */
  gpu: number | null;
  /** CPU package temp; null when the node reports no sensor. */
  cpu: number | null;
  /** Ordering key: max(gpu, cpu); offline nodes sink via -2, sensor-less via -1. */
  max: number;
  online: boolean;
}

/** Which sensor produced the hottest reading — `both` when GPU and CPU tie (IR-287). */
export type HottestSource = "gpu" | "cpu" | "both";

export interface FleetTemps {
  /** Hottest first (offline nodes last). */
  items: FleetTempItem[];
  /** The hottest readable node — the page-head token; null when nothing reads. */
  hottest: { name: string; tempC: number; source: HottestSource } | null;
}

/** Page-head label for the hottest reading's sensor (IR-287). */
export function hottestSourceLabel(source: HottestSource): string {
  return source === "both" ? "GPU/CPU" : source.toUpperCase();
}

/** Fleet thermal snapshot over the given nodes (callers pass spark nodes
 *  only — the NAS has no power/thermal telemetry). An offline node is a
 *  `— OFFLINE` item; an online node without sensors reports `—` per axis. */
export function fleetTemps(
  nodes: Array<{ id: string; name: string; online: boolean; snapshot: HardwareSnapshot | null | undefined }>,
): FleetTemps {
  const items: FleetTempItem[] = nodes.map((n) => {
    if (!n.online) return { id: n.id, name: n.name, gpu: null, cpu: null, max: -2, online: false };
    const gpuReadings = (n.snapshot?.gpus ?? []).map((g) => g.tempC).filter((t): t is number => t !== null);
    const gpu = gpuReadings.length > 0 ? Math.max(...gpuReadings) : null;
    const cpu = typeof n.snapshot?.cpu?.tempC === "number" ? (n.snapshot.cpu.tempC as number) : null;
    const max = gpu === null && cpu === null ? -1 : Math.max(gpu ?? -1, cpu ?? -1);
    return { id: n.id, name: n.name, gpu, cpu, max, online: true };
  });
  items.sort((a, b) => b.max - a.max);
  const hottest = items.find((i) => i.max >= 0);
  if (hottest === undefined) return { items, hottest: null };
  // max came from whichever axis equals it; an exact GPU = CPU tie names both.
  const source: HottestSource =
    hottest.gpu !== null && hottest.gpu === hottest.cpu ? "both" : hottest.gpu === hottest.max ? "gpu" : "cpu";
  return { items, hottest: { name: hottest.name, tempC: hottest.max, source } };
}

// ─── telemetry feed ─────────────────────────────────────────────────────────

export interface FeedLine {
  /** Server receive time of the event. */
  t: number;
  text: string;
}

function fmtDuration(ms: number | null): string {
  if (ms === null || ms < 0) return "";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** IR-248: product-report jobs (models-inventory, hygiene-*, staging-tree-audit,
 *  quarantine-prune, nas-delete-batch, …) stream their whole JSON payload as
 *  ONE final line — the feed renders a short summary instead (the job sheet
 *  keeps the raw output). Anything long or JSON-shaped is treated as payload. */
export function feedLineText(kind: string | undefined, line: string): string {
  const trimmed = line.trim();
  if (trimmed.length === 0) return line;
  if (trimmed.length > 400) {
    return `${kind ?? "job"}: report written${trimmed.length >= 1024 ? ` · ${(trimmed.length / 1024).toFixed(1)} KB` : ""}`;
  }
  // Short but brace-shaped: only a real JSON document counts as payload.
  if (!/^\s*[[{]/.test(line)) return line;
  try {
    JSON.parse(trimmed);
  } catch {
    return line;
  }
  return `${kind ?? "job"}: report written`;
}

function pct(n: number | null | undefined): string {
  return typeof n === "number" ? ` · ${Math.round(n)}%` : "";
}

/** Maps feed frames to display lines, newest last, capped. One feed for all
 *  event classes (owner decision, mockup round 5). */
export function feedLines(
  events: SseEvent[],
  nodeName: (id: string) => string,
  cap = 30,
  /** IR-102: job context (node id + kind + params) for job-progress labels. */
  jobById?: (jobId: string) => { nodeId: string; kind: string; params?: Record<string, unknown> } | undefined,
  /** IR-244: queue-row errors for failed download-queue terminal lines. */
  downloadError?: (name: string) => string | null,
): FeedLine[] {
  const lines: FeedLine[] = [];
  for (const event of events) {
    const node = "nodeId" in event && typeof event.nodeId === "string" ? nodeName(event.nodeId) : "node";
    switch (event.type) {
      case "job": {
        let text = `${node} · ${event.kind}${jobLabel(event.params)} ${event.status === "running" ? "started" : event.status}${event.durationMs !== null ? ` · ${fmtDuration(event.durationMs)}` : ""}`;
        // IR-244: a failed batch's reason lives in the queue rows (the
        // job-progress frames that carried it are transient, cap 120).
        if (event.kind === "download-queue" && event.status === "failed" && downloadError !== undefined) {
          const params = (event as { params?: { downloads?: Array<{ name?: unknown }> } }).params;
          const names = Array.isArray(params?.downloads)
            ? params!.downloads!.map((d) => (typeof d?.name === "string" ? d.name : null)).filter((n): n is string => n !== null)
            : [];
          const err = names.map((n) => downloadError(n)).find((e) => typeof e === "string" && e.length > 0) ?? null;
          if (err !== null) text += ` · ${err}`;
        }
        lines.push({ t: event.serverTimeMs, text });
        break;
      }
      case "job-progress": {
        // IR-102: the job's live output streams into the feed; the context
        // gives node and kind, falling back to the frame's node id.
        const job = jobById?.(event.jobId);
        const label = job !== undefined ? `${nodeName(job.nodeId)} · ${job.kind}${jobLabel(job.params)}: ` : `${node} · `;
        // IR-248: a full JSON payload line renders as a one-line summary.
        lines.push({ t: event.serverTimeMs, text: `${label}${feedLineText(job?.kind, event.line)}` });
        break;
      }
      case "thermal":
        lines.push({
          t: event.serverTimeMs,
          text: `${node} · GPU${event.gpuIndex} ${event.active.length > 0 ? `throttle: ${event.active.join(", ")}` : "throttle cleared"}`,
        });
        break;
      case "bench":
        lines.push({
          t: event.serverTimeMs,
          text: `${node} · ${event.bench} bench ${event.status}${event.progress?.label !== undefined && event.progress.label !== "" ? ` · ${event.progress.label}` : ""}${event.progress?.liveTps != null ? ` · ${Math.round(event.progress.liveTps)} tok/s` : ""}`,
        });
        break;
      case "node-online":
      case "node-offline":
        lines.push({ t: event.serverTimeMs, text: `${node} · ${event.type === "node-online" ? "online" : "offline"}` });
        break;
      case "setup-state":
        lines.push({ t: event.serverTimeMs, text: `setup · ${event.status}${event.health !== null ? ` · ${event.health}` : ""}${event.lastError !== null ? ` · ${event.lastError}` : ""}` });
        break;
      case "setup-log":
        // IR-124: the engine's own output streams into the feed while the
        // weights load — node and setup name prefix the line.
        lines.push({ t: event.serverTimeMs, text: `${node} · ${event.name}: ${event.line}` });
        break;
      case "setup-transfer":
        lines.push({
          t: event.serverTimeMs,
          text: `transfer · ${event.label} ${event.status}${event.progress?.percent != null ? pct(event.progress.percent) : ""}`,
        });
        break;
      case "network-test":
        // IRI-166: the hub's summary already names both nodes.
        lines.push({ t: event.serverTimeMs, text: event.summary });
        break;
      case "power":
        // IR-360/361: the hub's summary already names the node.
        lines.push({ t: event.serverTimeMs, text: `power · ${event.summary}` });
        break;
      default:
        break; // snapshot/llm/heartbeat never render
    }
  }
  return lines.slice(Math.max(0, lines.length - cap));
}
