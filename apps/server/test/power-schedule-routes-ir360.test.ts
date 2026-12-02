import { describe, expect, it } from "vitest";
import request from "supertest";
import { DEFAULT_POWER_SCHEDULE, EMPTY_SCHEDULE_STATE, type PowerSchedule, type PowerScheduleState } from "@irori/core";
import { createApp, type AppDeps } from "../src/app.js";
import { createRings } from "../src/rings.js";
import { createSseHub } from "../src/sse.js";
import type { JsonSetting } from "../src/power-settings.js";
import { makeFakeStore } from "./helpers.js";

/** IR-360: GET/PUT /api/v1/power/schedule. */

const A = "11111111-1111-4111-8111-111111111111";

function makeApp(tz = "Europe/Lisbon") {
  let sched: PowerSchedule = { ...DEFAULT_POWER_SCHEDULE, nodeIds: [] };
  let st: PowerScheduleState = { ...EMPTY_SCHEDULE_STATE, nodes: {} };
  const schedule: JsonSetting<PowerSchedule> = { get: async () => sched, set: async (v) => void (sched = v) };
  const state: JsonSetting<PowerScheduleState> = { get: async () => st, set: async (v) => void (st = v) };
  const deps = {
    getStore: () => makeFakeStore().store,
    getLlmStore: () => null,
    getHistory: () => null,
    getLlmHistory: () => null,
    dbHealthy: async () => true,
    rings: createRings(),
    sse: createSseHub({ heartbeatMs: 0 }),
    getHub: () => null,
    getHubTimezone: () => ({ get: async () => ({ timezone: tz }), set: async () => {} }),
    getPowerSchedule: () => ({ schedule, state }),
    version: "test",
    tag: null,
    staticDir: null,
  } as unknown as AppDeps;
  return createApp(deps);
}

describe("power schedule routes", () => {
  it("is off by default and reports the hub timezone", async () => {
    const res = await request(makeApp()).get("/api/v1/power/schedule");
    expect(res.status).toBe(200);
    expect(res.body.schedule.enabled).toBe(false);
    expect(res.body.timezone).toBe("Europe/Lisbon");
    expect(res.body.next).toBeNull();
  });

  it("saves a schedule and returns the next shutdown and power-on instants", async () => {
    const app = makeApp();
    const res = await request(app).put("/api/v1/power/schedule").send({ enabled: true, shutdownAt: "23:00", wakeAt: "07:00", nodeIds: [A] });
    expect(res.status).toBe(200);
    const shutdown = Date.parse(res.body.next.shutdownAt);
    const wake = Date.parse(res.body.next.wakeAt);
    expect(wake - shutdown).toBe(8 * 3_600_000);
    expect((await request(app).get("/api/v1/power/schedule")).body.schedule.nodeIds).toEqual([A]);
  });

  it("saving inside today's shutdown window marks today done, so nothing fires within the minute (review SHOULD 3)", async () => {
    const now = new Date();
    const hhmm = (d: Date) => `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
    // A shutdown time 20 minutes ago, in UTC (the test hub's zone is set below).
    const app = makeApp("UTC");
    const res = await request(app).put("/api/v1/power/schedule").send({ enabled: true, shutdownAt: hhmm(new Date(now.getTime() - 20 * 60_000)), wakeAt: null, nodeIds: [A] });
    expect(res.status).toBe(200);
    expect(res.body.state.runDate).not.toBeNull();
    expect(Object.keys(res.body.state.nodes)).toEqual([]);
    expect(Date.parse(res.body.next.shutdownAt) - now.getTime()).toBeGreaterThan(23 * 3_600_000);
  });

  it("rejects bad times, an enabled schedule with no Spark, and equal times", async () => {
    const app = makeApp();
    expect((await request(app).put("/api/v1/power/schedule").send({ enabled: true, shutdownAt: "24:00", wakeAt: null, nodeIds: [A] })).status).toBe(400);
    expect((await request(app).put("/api/v1/power/schedule").send({ enabled: true, shutdownAt: "23:00", wakeAt: "07:00", nodeIds: [] })).status).toBe(400);
    expect((await request(app).put("/api/v1/power/schedule").send({ enabled: true, shutdownAt: "23:00", wakeAt: "23:00", nodeIds: [A] })).status).toBe(400);
    expect((await request(app).put("/api/v1/power/schedule").send({ enabled: false, shutdownAt: "23:00", wakeAt: null, nodeIds: [] })).status).toBe(200);
  });
});
