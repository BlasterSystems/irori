/**
 * IR-325: the capture proxy's live window — a bounded ring of completed
 * captures from which per-port realtime figures are derived. Pure, so the
 * math is testable without sockets; `CaptureProxy` feeds it one record per
 * completed capture plus its open capture start times.
 *
 * All rates follow the lab convention the probe and benchmarks use: decode
 * is completion tokens per decode second (first→last delta); TTFT is
 * request start → first content delta. A null means "no sample", never 0.
 */

export interface LiveRecord {
  /** Completion time (the proxy's clock). */
  atMs: number;
  /** Request start (the proxy's clock). */
  startedAtMs: number;
  /** Start → first content delta; null when nothing streamed. */
  ttftMs: number | null;
  /** Completion tokens per decode second (first→last delta window). */
  decodeTps: number | null;
  completionTokens: number;
  /** prompt − cached: the tokens prefill actually computed. */
  computedPromptTokens: number;
  failed: boolean;
}

export interface LiveStats {
  windowSec: number;
  requests: number;
  errors: number;
  /** Open captured requests right now (probe GETs are never counted). */
  inFlight: number;
  /** Requests that carried TTFT — the percentile denominator. */
  timedRequests: number;
  /** Requests that carried a decode rate — the per-stream denominator. */
  decodeRequests: number;
  /** Token-weighted mean of the per-request decode rates. */
  decodeTpsPerStream: number | null;
  /** Σ completion tokens / window — the endpoint's aggregate rate. */
  decodeTpsTotal: number | null;
  ttftP50Ms: number | null;
  ttftP95Ms: number | null;
  /** Uncontended requests that carried a prefill estimate. */
  prefillRequests: number;
  /** Σ computed prompt tokens / Σ prefill time (estimate; null when
   *  contended or unsampled — research doc §3a). */
  prefillTps: number | null;
}

/** Ring cap: enough requests for percentiles, small enough to stay flat. */
export const LIVE_RECORD_CAP = 256;
/** Records older than this can never answer a live window again. */
export const LIVE_MAX_WINDOW_MS = 5 * 60_000;

export function pushLiveRecord(records: LiveRecord[], record: LiveRecord, cap = LIVE_RECORD_CAP): void {
  records.push(record);
  if (records.length > cap) records.splice(0, records.length - cap);
}

/** Drops records that can no longer answer any live window. */
export function pruneLiveRecords(records: LiveRecord[], nowMs: number, maxAgeMs = LIVE_MAX_WINDOW_MS): void {
  const cutoff = nowMs - maxAgeMs;
  let first = 0;
  while (first < records.length && records[first]!.atMs <= cutoff) first += 1;
  if (first > 0) records.splice(0, first);
}

function percentile(sorted: number[], q: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[idx]!;
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

/**
 * True when any other request overlapped this one's TTFT window — its TTFT
 * then includes queue/step time that is not prefill, so it must not feed
 * the prefill estimate.
 */
function isContended(record: LiveRecord, others: readonly LiveRecord[], activeStarts: readonly number[]): boolean {
  const prefillEnd = record.startedAtMs + (record.ttftMs ?? 0);
  for (const other of others) {
    if (other === record) continue;
    if (other.startedAtMs < prefillEnd && other.atMs > record.startedAtMs) return true;
  }
  // An open capture started before the prefill window closed overlaps it.
  for (const startedAtMs of activeStarts) {
    if (startedAtMs < prefillEnd) return true;
  }
  return false;
}

export function computeLiveStats(
  records: readonly LiveRecord[],
  windowMs: number,
  nowMs: number,
  activeStarts: readonly number[] = [],
): LiveStats {
  const cutoff = nowMs - windowMs;
  const window = records.filter((r) => r.atMs > cutoff && r.atMs <= nowMs);
  const ttfts = window.map((r) => r.ttftMs).filter((v): v is number => v !== null).sort((a, b) => a - b);
  const decodable = window.filter((r) => r.decodeTps !== null && r.completionTokens > 0);
  const decodeWeight = decodable.reduce((s, r) => s + r.completionTokens, 0);
  const totalTokens = window.reduce((s, r) => s + r.completionTokens, 0);
  const prefill = window.filter(
    (r) => r.computedPromptTokens > 0 && (r.ttftMs ?? 0) > 0 && !isContended(r, window, activeStarts),
  );
  const prefillWeight = prefill.reduce((s, r) => s + (r.ttftMs ?? 0), 0);
  return {
    windowSec: Math.round(windowMs / 1000),
    requests: window.length,
    errors: window.filter((r) => r.failed).length,
    inFlight: activeStarts.length,
    timedRequests: ttfts.length,
    decodeRequests: decodable.length,
    decodeTpsPerStream:
      decodeWeight > 0 ? round2(decodable.reduce((s, r) => s + (r.decodeTps ?? 0) * r.completionTokens, 0) / decodeWeight) : null,
    decodeTpsTotal: totalTokens > 0 ? round2(totalTokens / (windowMs / 1000)) : null,
    ttftP50Ms: percentile(ttfts, 0.5),
    ttftP95Ms: percentile(ttfts, 0.95),
    prefillRequests: prefill.length,
    prefillTps: prefillWeight > 0 ? round2(prefill.reduce((s, r) => s + r.computedPromptTokens, 0) / (prefillWeight / 1000)) : null,
  };
}
