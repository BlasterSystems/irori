import {
  nextOccurrenceMs,
  prevOccurrenceMs,
  zonedClock,
  type PowerEvent,
  type PowerSchedule,
  type PowerScheduleState,
} from "@irori/core";
import type { ActivityTracker } from "./activity.js";
import { fleetTargets, type FleetTarget, type HostResolver } from "./fleet-power.js";
import { POWER_GRACE_S } from "./power.js";
import type { AgentHub } from "./hub.js";
import type { JsonSetting } from "./power-settings.js";

/**
 * IR-360 (ADR-0030): the daily power schedule. `tick()` runs once a minute:
 *
 * - At the shutdown time (hub timezone) it starts the day's run: every
 *   selected, enabled Spark that is not the hub's own host becomes pending.
 * - Each pending node is shut down unless it showed an inference request in
 *   the last 10 minutes; a busy node is retried every 5 minutes until two
 *   hours after the run started, then skipped for the day.
 * - With a power-on time set, a node whose agent has the ACPI wake timer is
 *   sent `wakeInS` (seconds to the next power-on); the agent powers off only
 *   once the timer is armed.
 *
 * The run state is persisted, so a hub restart neither repeats nor loses a run.
 * The day's window is measured from the latest shutdown instant, so a hub
 * that comes back after midnight still catches up within the 2 hours.
 */

export const RETRY_MS = 5 * 60_000;
export const CUTOFF_MS = 2 * 3_600_000;
/** A power-on closer than this to the shutdown is not armed (boot + grace). */
export const MIN_WAKE_S = 300;

export interface PowerSchedulerDeps {
  schedule: JsonSetting<PowerSchedule>;
  state: JsonSetting<PowerScheduleState>;
  timezone: () => Promise<string>;
  listNodes: () => Promise<Array<{ id: string; name: string; kind: string; enabled: boolean; host: string }>>;
  hub: () => Pick<AgentHub, "online" | "shutdownNode" | "supportsTimedWake"> | null;
  activity: ActivityTracker;
  /**
   * Setups with their members: a node is busy when any running setup it
   * belongs to has a busy member (cluster workers report no traffic; their
   * head does).
   */
  listSetups?: () => Promise<Array<{ headNodeId: string; nodes: Array<{ nodeId: string }>; status: string }>>;
  /** IR-361: record serving setups before the dispatch; forget them when the node did not go down. */
  restore?: { record(nodeIds: readonly string[]): Promise<void>; forget(nodeIds: readonly string[]): Promise<void> };
  /** ADR-0030 decision 6: one audit row per scheduled dispatch. */
  audit?: (entry: { nodeId: string; name: string; ok: boolean; summary: string; error: string | null }) => void;
  emit: (event: PowerEvent) => void;
  now?: () => number;
  /** Test hooks for the hub-host check. */
  local?: Set<string>;
  resolve?: HostResolver;
}

export interface PowerScheduler {
  tick(): Promise<void>;
}

/** The date key and start instant of the run `nowMs` falls in, or null outside every window. */
export function currentWindow(shutdownAt: string, nowMs: number, tz: string): { date: string; startMs: number } | null {
  const startMs = prevOccurrenceMs(shutdownAt, nowMs, tz);
  return nowMs - startMs < CUTOFF_MS ? { date: zonedClock(startMs, tz).date, startMs } : null;
}

export function createPowerScheduler(deps: PowerSchedulerDeps): PowerScheduler {
  const now = deps.now ?? Date.now;
  let running = false;

  function event(kind: PowerEvent["kind"], nodeId: string | null, summary: string): void {
    deps.emit({ type: "power", serverTimeMs: now(), nodeId, kind, summary });
  }

  async function targetsFor(schedule: PowerSchedule): Promise<FleetTarget[]> {
    const { targets } = await fleetTargets(await deps.listNodes(), {
      only: schedule.nodeIds,
      ...(deps.local === undefined ? {} : { local: deps.local }),
      ...(deps.resolve === undefined ? {} : { resolve: deps.resolve }),
    });
    return targets;
  }

  async function startRun(schedule: PowerSchedule, date: string, t: number, windowStartMs: number): Promise<PowerScheduleState> {
    const targets = await targetsFor(schedule);
    const nodes: PowerScheduleState["nodes"] = {};
    for (const n of targets) nodes[n.id] = { name: n.name, status: "pending", atMs: t, nextTryAtMs: null, wakeAtMs: null, error: null };
    // The 2 h cut-off runs from the shutdown time, not from a late start.
    return { runDate: date, startedAtMs: windowStartMs, nodes };
  }

  async function step(): Promise<void> {
    const schedule = await deps.schedule.get();
    let state = await deps.state.get();
    const tz = await deps.timezone();
    const t = now();
    let dirty = false;

    if (schedule.enabled) {
      const window = currentWindow(schedule.shutdownAt, t, tz);
      if (window !== null && state.runDate !== window.date) {
        state = await startRun(schedule, window.date, t, window.startMs);
        dirty = true;
      }
    }

    const startedAt = state.startedAtMs;
    const hub = deps.hub();
    const open = Object.entries(state.nodes).filter(([, n]) => n.status === "pending" || n.status === "busy");
    if (startedAt !== null && hub !== null && open.length > 0 && schedule.enabled) {
      // Re-read every tick: an operator may drop a node from the schedule, or
      // disable it, while it is being retried.
      const stillTargets = new Set((await targetsFor(schedule)).map((x) => x.id));
      // Without the setup list a cluster worker's busy head is invisible:
      // dispatch nothing this tick (a missing signal means "do nothing").
      let setups: Awaited<ReturnType<NonNullable<PowerSchedulerDeps["listSetups"]>>> = [];
      if (deps.listSetups !== undefined) {
        try {
          setups = await deps.listSetups();
        } catch {
          if (dirty) await deps.state.set(state);
          return;
        }
      }
      const busy = (nodeId: string): boolean => {
        if (deps.activity.isBusy(nodeId)) return true;
        return setups.some((s) => {
          if (s.status !== "running" && s.status !== "starting") return false;
          const members = [s.headNodeId, ...s.nodes.map((m) => m.nodeId)];
          return members.includes(nodeId) && members.some((m) => deps.activity.isBusy(m));
        });
      };
      for (const [nodeId, n] of open) {
        if (!stillTargets.has(nodeId)) {
          state.nodes[nodeId] = { ...n, status: "removed", atMs: t, nextTryAtMs: null };
          dirty = true;
          continue;
        }
        if (n.nextTryAtMs !== null && t < n.nextTryAtMs) continue;
        if (t - startedAt >= CUTOFF_MS) {
          state.nodes[nodeId] = { ...n, status: "skipped-busy", atMs: t, nextTryAtMs: null };
          event("schedule-skipped", nodeId, `${n.name} · busy for 2 h — scheduled shutdown skipped today`);
          dirty = true;
          continue;
        }
        if (!hub.online().has(nodeId)) {
          state.nodes[nodeId] = { ...n, status: "offline", atMs: t, nextTryAtMs: null };
          event("schedule-offline", nodeId, `${n.name} · offline at the scheduled shutdown`);
          dirty = true;
          continue;
        }
        if (busy(nodeId)) {
          if (n.status !== "busy") event("schedule-busy", nodeId, `${n.name} · serving inference — scheduled shutdown retries every 5 min`);
          state.nodes[nodeId] = { ...n, status: "busy", atMs: t, nextTryAtMs: t + RETRY_MS };
          dirty = true;
          continue;
        }
        let wakeInS: number | undefined;
        let wakeAtMs: number | null = null;
        if (schedule.wakeAt !== null && hub.supportsTimedWake(nodeId)) {
          wakeAtMs = nextOccurrenceMs(schedule.wakeAt, t, tz);
          const s = Math.floor((wakeAtMs - t) / 1000);
          if (s >= MIN_WAKE_S) wakeInS = s;
          else wakeAtMs = null;
        }
        await deps.restore?.record([nodeId]).catch(() => {
          // A failed restore record must not keep the node up.
        });
        const ack = await hub.shutdownNode(nodeId, POWER_GRACE_S, "schedule", wakeInS);
        if (ack === null || !ack.ok) {
          const error = ack === null ? "node agent did not reply" : (ack.error ?? "shutdown refused");
          // The node stayed up: nothing to restore later.
          await deps.restore?.forget([nodeId]).catch(() => {});
          state.nodes[nodeId] = { ...n, status: "failed", atMs: t, nextTryAtMs: null, error: error.slice(0, 500) };
          event("schedule-failed", nodeId, `${n.name} · scheduled shutdown failed: ${error}`);
          deps.audit?.({ nodeId, name: n.name, ok: false, summary: `scheduled shutdown for ${n.name} failed`, error });
        } else {
          const status = wakeInS === undefined ? "shutdown-no-wake" : "shutdown";
          state.nodes[nodeId] = { ...n, status, atMs: t, nextTryAtMs: null, wakeAtMs };
          event(
            "schedule-shutdown",
            nodeId,
            wakeInS === undefined
              ? `${n.name} · scheduled shutdown${schedule.wakeAt === null ? "" : " — no power-on (no wake timer on this node)"}`
              : `${n.name} · scheduled shutdown, power-on at ${new Date(wakeAtMs!).toISOString()}`,
          );
          deps.audit?.({
            nodeId,
            name: n.name,
            ok: true,
            summary: `scheduled shutdown for ${n.name}${wakeAtMs === null ? " (no power-on)" : `, power-on at ${new Date(wakeAtMs).toISOString()}`}`,
            error: null,
          });
        }
        dirty = true;
      }
    }
    if (dirty) await deps.state.set(state);
  }

  return {
    async tick() {
      if (running) return; // a slow dispatch never overlaps the next minute
      running = true;
      try {
        await step();
      } finally {
        running = false;
      }
    },
  };
}
