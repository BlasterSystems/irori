import { describe, expect, it } from "vitest";
import { EMPTY_SCHEDULE_STATE, type LlmPortSnapshot, type PowerEvent, type PowerSchedule, type PowerScheduleState } from "@irori/core";
import { createActivityTracker } from "../src/activity.js";
import { createPowerScheduler, CUTOFF_MS, RETRY_MS } from "../src/power-schedule.js";
import type { JsonSetting } from "../src/power-settings.js";

/** IR-360 (ADR-0030): the daily power schedule. */

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const HUBHOST = "33333333-3333-4333-8333-333333333333";
const NAS = "44444444-4444-4444-8444-444444444444";

function memory<T>(initial: T): JsonSetting<T> & { value: () => T } {
  let v = structuredClone(initial);
  return { get: async () => structuredClone(v), set: async (x) => void (v = structuredClone(x)), value: () => v };
}

interface Opts {
  schedule?: Partial<PowerSchedule>;
  setups?: Array<{ headNodeId: string; nodes: Array<{ nodeId: string }>; status: string }>;
  setupsFail?: boolean;
  tz?: string;
  startMs: number;
  offline?: string[];
  noTimedWake?: string[];
  nack?: string;
}

function harness(opts: Opts) {
  let t = opts.startMs;
  const now = () => t;
  // The tracker starts 15 min before the test clock: past its warm-up window.
  let trackerNow = t - 15 * 60_000;
  const activity = createActivityTracker(() => trackerNow);
  trackerNow = t;
  const schedule = memory<PowerSchedule>({ enabled: true, shutdownAt: "23:00", wakeAt: "07:00", nodeIds: [A, B, HUBHOST, NAS], ...opts.schedule });
  const state = memory<PowerScheduleState>({ ...EMPTY_SCHEDULE_STATE, nodes: {} });
  const shutdowns: Array<{ nodeId: string; wakeInS: number | undefined; origin: string }> = [];
  const events: PowerEvent[] = [];
  const before: string[] = [];
  const forgotten: string[] = [];
  const audits: Array<{ nodeId: string; ok: boolean }> = [];
  const online = new Set([A, B, HUBHOST, NAS].filter((id) => !(opts.offline ?? []).includes(id)));
  const make = () =>
    createPowerScheduler({
      schedule,
      state,
      timezone: async () => opts.tz ?? "UTC",
      listNodes: async () => [
        { id: A, name: "dgx1", kind: "spark", enabled: true, host: "10.0.10.4" },
        { id: B, name: "dgx2", kind: "spark", enabled: true, host: "10.0.10.5" },
        { id: HUBHOST, name: "hubspark", kind: "spark", enabled: true, host: "10.0.10.9" },
        { id: NAS, name: "nas", kind: "nas", enabled: true, host: "10.0.10.26" },
      ],
      hub: () => ({
        online: () => online,
        supportsTimedWake: (id: string) => !(opts.noTimedWake ?? []).includes(id),
        shutdownNode: async (nodeId: string, _g: number, origin: string, wakeInS?: number) => {
          shutdowns.push({ nodeId, wakeInS, origin });
          return opts.nack !== undefined && nodeId === A
            ? { type: "node-shutdown-ack" as const, id: "x", ok: false, error: opts.nack }
            : { type: "node-shutdown-ack" as const, id: "x", ok: true, error: null };
        },
      }),
      activity,
      restore: { record: async (ids) => void before.push(...ids), forget: async (ids) => void forgotten.push(...ids) },
      listSetups: async () => {
        if (opts.setupsFail) throw new Error("db hiccup");
        return opts.setups ?? [];
      },
      audit: ({ nodeId, ok }) => void audits.push({ nodeId, ok }),
      emit: (e) => events.push(e),
      now,
      local: new Set(["10.0.10.9"]),
      resolve: async () => [],
    });
  let scheduler = make();
  return {
    activity,
    schedule,
    state,
    shutdowns,
    events,
    before,
    forgotten,
    audits,
    tick: () => scheduler.tick(),
    restartHub: () => {
      scheduler = make();
    },
    advance(ms: number) {
      t += ms;
      trackerNow = t;
    },
    busy(nodeId: string) {
      activity.noteProbe(nodeId, [{ port: 8081, queueRunning: 1 } as LlmPortSnapshot]);
    },
  };
}

const at = (iso: string) => Date.parse(iso);

describe("power schedule", () => {
  it("does nothing before the shutdown time", async () => {
    const h = harness({ startMs: at("2026-12-02T22:59:00Z") });
    await h.tick();
    expect(h.shutdowns).toEqual([]);
    expect(h.state.value().runDate).toBeNull();
  });

  it("shuts idle Sparks down at the shutdown time with a wake timer to the power-on time", async () => {
    const h = harness({ startMs: at("2026-12-02T23:00:00Z") });
    await h.tick();
    expect(h.shutdowns.map((s) => s.nodeId).sort()).toEqual([A, B].sort());
    // 23:00 → 07:00 next day = 8 h.
    expect(h.shutdowns.every((s) => s.wakeInS === 8 * 3600 && s.origin === "schedule")).toBe(true);
    expect(h.state.value().runDate).toBe("2026-12-02");
    expect(h.state.value().nodes[A]!.status).toBe("shutdown");
    expect(h.state.value().nodes[A]!.wakeAtMs).toBe(at("2026-12-03T07:00:00Z"));
    expect(h.before.sort()).toEqual([A, B].sort());
  });

  it("never includes the hub's own host or non-Sparks", async () => {
    const h = harness({ startMs: at("2026-12-02T23:00:00Z") });
    await h.tick();
    expect(Object.keys(h.state.value().nodes).sort()).toEqual([A, B].sort());
  });

  it("retries a busy node every 5 minutes and shuts it down once idle", async () => {
    const h = harness({ startMs: at("2026-12-02T23:00:00Z") });
    h.busy(A);
    await h.tick();
    expect(h.shutdowns.map((s) => s.nodeId)).toEqual([B]);
    expect(h.state.value().nodes[A]!.status).toBe("busy");
    expect(h.events.filter((e) => e.kind === "schedule-busy")).toHaveLength(1);
    h.advance(60_000); // still within the retry interval
    await h.tick();
    expect(h.shutdowns).toHaveLength(1);
    h.advance(10 * 60_000); // 11 min after the request: idle now
    await h.tick();
    expect(h.shutdowns.map((s) => s.nodeId)).toEqual([B, A]);
    expect(h.state.value().nodes[A]!.status).toBe("shutdown");
  });

  it("skips a node still busy two hours after the run started", async () => {
    const h = harness({ startMs: at("2026-12-02T23:00:00Z") });
    for (let m = 0; m <= CUTOFF_MS; m += RETRY_MS) {
      h.busy(A);
      await h.tick();
      h.advance(RETRY_MS);
    }
    await h.tick();
    expect(h.state.value().nodes[A]!.status).toBe("skipped-busy");
    expect(h.shutdowns.map((s) => s.nodeId)).toEqual([B]);
    expect(h.events.some((e) => e.kind === "schedule-skipped" && e.nodeId === A)).toBe(true);
  });

  it("records an offline node and sends it nothing", async () => {
    const h = harness({ startMs: at("2026-12-02T23:00:00Z"), offline: [B] });
    await h.tick();
    expect(h.state.value().nodes[B]!.status).toBe("offline");
    expect(h.shutdowns.map((s) => s.nodeId)).toEqual([A]);
  });

  it("shuts down without a wake timer where the agent has none, and says so", async () => {
    const h = harness({ startMs: at("2026-12-02T23:00:00Z"), noTimedWake: [B] });
    await h.tick();
    expect(h.shutdowns.find((s) => s.nodeId === B)!.wakeInS).toBeUndefined();
    expect(h.state.value().nodes[B]!.status).toBe("shutdown-no-wake");
    expect(h.events.find((e) => e.nodeId === B)!.summary).toContain("no power-on");
  });

  it("sends no wake timer when the power-on time is null", async () => {
    const h = harness({ startMs: at("2026-12-02T23:00:00Z"), schedule: { wakeAt: null } });
    await h.tick();
    expect(h.shutdowns.every((s) => s.wakeInS === undefined)).toBe(true);
  });

  it("marks a node failed when its agent refuses (wake timer not armed), forgets its restore record and audits", async () => {
    const h = harness({ startMs: at("2026-12-02T23:00:00Z"), nack: "wake timer not armed, staying up: EACCES" });
    await h.tick();
    expect(h.state.value().nodes[A]).toMatchObject({ status: "failed", error: "wake timer not armed, staying up: EACCES" });
    expect(h.forgotten).toEqual([A]);
    expect(h.audits.find((a) => a.nodeId === A)).toEqual({ nodeId: A, ok: false });
    expect(h.audits.find((a) => a.nodeId === B)).toEqual({ nodeId: B, ok: true });
  });

  it("keeps a cluster worker up while its head is serving (review BLOCK 1)", async () => {
    const h = harness({ startMs: at("2026-12-02T23:00:00Z"), setups: [{ headNodeId: A, nodes: [{ nodeId: B }], status: "running" }] });
    h.busy(A);
    await h.tick();
    expect(h.shutdowns).toEqual([]);
    expect(h.state.value().nodes[B]!.status).toBe("busy");
    h.advance(11 * 60_000);
    await h.tick();
    expect(h.shutdowns.map((s) => s.nodeId).sort()).toEqual([A, B].sort());
  });

  it("leaves alone a node removed from the schedule while it was being retried (review SHOULD 4)", async () => {
    const h = harness({ startMs: at("2026-12-02T23:00:00Z") });
    h.busy(B);
    await h.tick();
    expect(h.shutdowns.map((s) => s.nodeId)).toEqual([A]);
    await h.schedule.set({ ...(await h.schedule.get()), nodeIds: [A] });
    h.advance(11 * 60_000);
    await h.tick();
    expect(h.shutdowns.map((s) => s.nodeId)).toEqual([A]);
    expect(h.state.value().nodes[B]!.status).toBe("removed");
  });

  it("does not repeat the day's run after a hub restart", async () => {
    const h = harness({ startMs: at("2026-12-02T23:00:00Z") });
    await h.tick();
    h.restartHub();
    h.advance(5 * 60_000);
    await h.tick();
    expect(h.shutdowns).toHaveLength(2);
  });

  it("runs again the next day", async () => {
    const h = harness({ startMs: at("2026-12-02T23:00:00Z") });
    await h.tick();
    h.advance(24 * 3_600_000);
    await h.tick();
    expect(h.shutdowns).toHaveLength(4);
    expect(h.state.value().runDate).toBe("2026-12-03");
  });

  it("starts a late run when the hub comes up inside the 2 h window, across midnight, not after it (review SHOULD 7)", async () => {
    const late = harness({ startMs: at("2026-12-02T23:30:00Z") });
    await late.tick();
    expect(late.shutdowns).toHaveLength(2);
    const afterMidnight = harness({ startMs: at("2026-12-03T00:30:00Z") });
    await afterMidnight.tick();
    expect(afterMidnight.shutdowns).toHaveLength(2);
    expect(afterMidnight.state.value().runDate).toBe("2026-12-02");
    const tooLate = harness({ startMs: at("2026-12-03T01:30:00Z") });
    await tooLate.tick();
    expect(tooLate.shutdowns).toHaveLength(0);
  });

  it("dispatches nothing while the setup list cannot be read (review R2)", async () => {
    const h = harness({ startMs: at("2026-12-02T23:00:00Z"), setupsFail: true });
    await h.tick();
    expect(h.shutdowns).toEqual([]);
    expect(h.state.value().runDate).toBe("2026-12-02");
  });

  it("measures the 2 h cut-off from the shutdown time, not from a late start (review R3)", async () => {
    const h = harness({ startMs: at("2026-12-03T00:30:00Z") });
    h.busy(A);
    await h.tick();
    expect(h.state.value().startedAtMs).toBe(at("2026-12-02T23:00:00Z"));
    h.advance(31 * 60_000); // 01:01 — past 23:00 + 2 h
    h.busy(A);
    await h.tick();
    expect(h.state.value().nodes[A]!.status).toBe("skipped-busy");
  });

  it("does nothing while disabled", async () => {
    const h = harness({ startMs: at("2026-12-02T23:00:00Z"), schedule: { enabled: false } });
    await h.tick();
    expect(h.shutdowns).toEqual([]);
  });

  it("reads times in the hub timezone across a DST change", async () => {
    // New York, fall back on 2026-11-01: 23:00 EDT Oct 31 (03:00Z) → 07:00 EST (12:00Z) is 9 h.
    const h = harness({ startMs: at("2026-11-01T03:00:00Z"), tz: "America/New_York" });
    await h.tick();
    expect(h.state.value().runDate).toBe("2026-10-31");
    expect(h.shutdowns[0]!.wakeInS).toBe(9 * 3600);
  });
});

describe("activity tracker", () => {
  it("counts every node as busy for one window after the hub starts", () => {
    let t = 0;
    const a = createActivityTracker(() => t);
    expect(a.isBusy(A)).toBe(true);
    t = 10 * 60_000;
    expect(a.isBusy(A)).toBe(false);
  });

  it("marks activity from probe queues, rising token counters and the capture proxy", () => {
    let t = 0;
    const a = createActivityTracker(() => t);
    t = 20 * 60_000;
    a.noteProbe(A, [{ port: 8081, queueRunning: 0, queueWaiting: 0, tokens: { generated: 100 } } as unknown as LlmPortSnapshot]);
    expect(a.isBusy(A)).toBe(false); // first counter sample is a baseline
    a.noteProbe(A, [{ port: 8081, queueRunning: 0, queueWaiting: 0, tokens: { generated: 140 } } as unknown as LlmPortSnapshot]);
    expect(a.isBusy(A)).toBe(true);
    a.noteLive(B, [{ inFlight: 0, requests: 2 } as never]);
    expect(a.isBusy(B)).toBe(true);
    t += 10 * 60_000;
    expect(a.isBusy(A)).toBe(false);
  });
});
