import {
  hhmmToMinutes,
  nextOccurrenceMs,
  zonedClock,
  type PowerEvent,
  type PowerSchedule,
  type PowerScheduleState,
} from "@irori/core";
import type { ActivityTracker } from "./activity.js";
import { fleetTargets, type HostResolver } from "./fleet-power.js";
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
  /** IR-361: called right before a node's scheduled shutdown is dispatched. */
  beforeShutdown?: (nodeId: string) => Promise<void>;
  emit: (event: PowerEvent) => void;
  now?: () => number;
  /** Test hooks for the hub-host check. */
  local?: Set<string>;
  resolve?: HostResolver;
}

export interface PowerScheduler {
  tick(): Promise<void>;
}

export function createPowerScheduler(deps: PowerSchedulerDeps): PowerScheduler {
  const now = deps.now ?? Date.now;
  let running = false;

  function event(kind: PowerEvent["kind"], nodeId: string | null, summary: string): void {
    deps.emit({ type: "power", serverTimeMs: now(), nodeId, kind, summary });
  }

  async function startRun(schedule: PowerSchedule, date: string, t: number): Promise<PowerScheduleState> {
    const { targets } = await fleetTargets(await deps.listNodes(), {
      only: schedule.nodeIds,
      ...(deps.local === undefined ? {} : { local: deps.local }),
      ...(deps.resolve === undefined ? {} : { resolve: deps.resolve }),
    });
    const nodes: PowerScheduleState["nodes"] = {};
    for (const n of targets) nodes[n.id] = { name: n.name, status: "pending", atMs: t, nextTryAtMs: null, wakeAtMs: null, error: null };
    return { runDate: date, startedAtMs: t, nodes };
  }

  async function step(): Promise<void> {
    const schedule = await deps.schedule.get();
    let state = await deps.state.get();
    const tz = await deps.timezone();
    const t = now();
    let dirty = false;

    if (schedule.enabled) {
      const clock = zonedClock(t, tz);
      const shutdownMin = hhmmToMinutes(schedule.shutdownAt);
      const inWindow = clock.minutes >= shutdownMin && clock.minutes < shutdownMin + CUTOFF_MS / 60_000;
      if (inWindow && state.runDate !== clock.date) {
        state = await startRun(schedule, clock.date, t);
        dirty = true;
      }
    }

    const startedAt = state.startedAtMs;
    const hub = deps.hub();
    if (startedAt !== null && hub !== null) {
      for (const [nodeId, n] of Object.entries(state.nodes)) {
        if (n.status !== "pending" && n.status !== "busy") continue;
        if (!schedule.enabled) break; // disabled mid-run: leave the rest alone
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
        if (deps.activity.isBusy(nodeId)) {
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
        try {
          await deps.beforeShutdown?.(nodeId);
        } catch {
          // A failed restore record must not keep the node up; IR-361 logs it.
        }
        const ack = await hub.shutdownNode(nodeId, POWER_GRACE_S, "schedule", wakeInS);
        if (ack === null || !ack.ok) {
          const error = ack === null ? "node agent did not reply" : (ack.error ?? "shutdown refused");
          state.nodes[nodeId] = { ...n, status: "failed", atMs: t, nextTryAtMs: null, error: error.slice(0, 500) };
          event("schedule-failed", nodeId, `${n.name} · scheduled shutdown failed: ${error}`);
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
