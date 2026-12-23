import type { HubStatus, HubStatusEvent, HubStatusReason } from "@irori/core";

/**
 * IR-372: store-independent hub readiness. The tracker lives in memory and
 * never touches Postgres, so `/readyz` and `hub-status` SSE work while the
 * database is unreachable. No connection strings or driver messages are
 * exposed; the reason is a fixed code and full errors stay in logs.
 */
export interface HubStatusTracker {
  snapshot(): HubStatus;
  noDatabase(): void;
  migrating(attempt: number): void;
  retrying(attempt: number, reason: HubStatusReason, retryInMs: number): void;
  ready(): void;
  probeOutage(retryInMs: number): void;
}

export interface HubStatusTrackerOptions {
  version: string;
  tag: string | null;
  now?: () => number;
  onTransition?: (event: HubStatusEvent) => void;
}

type StatusFields = Omit<HubStatus, "version" | "tag">;

const INITIAL: StatusFields = {
  ready: false,
  phase: "starting",
  reason: null,
  attempt: 0,
  retryInMs: null,
};

export function createHubStatusTracker(opts: HubStatusTrackerOptions): HubStatusTracker {
  const now = opts.now ?? (() => Date.now());
  let current: HubStatus = { ...INITIAL, version: opts.version, tag: opts.tag };

  function set(next: StatusFields): void {
    if (
      current.ready === next.ready &&
      current.phase === next.phase &&
      current.reason === next.reason &&
      current.attempt === next.attempt &&
      current.retryInMs === next.retryInMs
    ) {
      return;
    }
    current = { ...next, version: opts.version, tag: opts.tag };
    opts.onTransition?.({ type: "hub-status", serverTimeMs: now(), ...current });
  }

  return {
    snapshot: () => ({ ...current }),
    noDatabase: () =>
      set({ ready: false, phase: "no-database", reason: "no-database", attempt: 0, retryInMs: null }),
    migrating: (attempt) =>
      set({ ready: false, phase: "migrating", reason: null, attempt, retryInMs: null }),
    retrying: (attempt, reason, retryInMs) =>
      set({ ready: false, phase: "retrying", reason, attempt, retryInMs }),
    ready: () =>
      set({ ready: true, phase: "ready", reason: null, attempt: current.attempt, retryInMs: null }),
    // Post-boot outage: no migration attempt is active, so attempt resets to 0.
    probeOutage: (retryInMs) =>
      set({ ready: false, phase: "retrying", reason: "database-unreachable", attempt: 0, retryInMs }),
  };
}

/** Cost of one probe every 10 s: a single `select 1`; never per request. */
export const HUB_DB_PROBE_MS = 10_000;

/** Schedules a repeating callback and returns its stop function. */
export type IntervalScheduler = (callback: () => void, ms: number) => () => void;

export interface DbProbeOptions {
  isHealthy: () => Promise<boolean>;
  tracker: HubStatusTracker;
  intervalMs?: number;
  schedule?: IntervalScheduler;
}

const scheduleInterval: IntervalScheduler = (callback, ms) => {
  const timer = setInterval(callback, ms);
  if (typeof timer === "object" && timer !== null && "unref" in timer && typeof timer.unref === "function") {
    timer.unref();
  }
  return () => clearInterval(timer);
};

/**
 * IR-372: after boot wiring, watch the live DB connection on a cheap cadence.
 * A failure flips readiness/SSE to retrying (database-unreachable); recovery
 * flips it back to ready so clients reload without a page refresh.
 */
export function startDbProbe(opts: DbProbeOptions): () => void {
  const intervalMs = opts.intervalMs ?? HUB_DB_PROBE_MS;
  const schedule = opts.schedule ?? scheduleInterval;
  let stopped = false;
  let inFlight = false;

  const tick = async (): Promise<void> => {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      const healthy = await opts.isHealthy().then(
        (ok) => ok,
        () => false,
      );
      if (stopped) return;
      const current = opts.tracker.snapshot();
      if (healthy) {
        if (!current.ready) opts.tracker.ready();
      } else if (current.ready) {
        opts.tracker.probeOutage(intervalMs);
      }
    } finally {
      inFlight = false;
    }
  };

  const stopSchedule = schedule(() => void tick(), intervalMs);
  return () => {
    stopped = true;
    stopSchedule();
  };
}
