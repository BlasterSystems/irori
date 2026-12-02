import { describe, expect, it } from "vitest";
import request from "supertest";
import { isValidTimezone, type HubTimezone } from "@irori/core";
import { createApp, type AppDeps } from "../src/app.js";
import { createRings } from "../src/rings.js";
import { createSseHub } from "../src/sse.js";
import type { JsonSetting } from "../src/power-settings.js";
import { makeFakeStore } from "./helpers.js";

/** IR-359: hub timezone setting (UTC by default, IANA names only). */

function makeApp(initial: HubTimezone | null) {
  let value: HubTimezone = initial ?? { timezone: "UTC" };
  const setting: JsonSetting<HubTimezone> = { get: async () => value, set: async (v) => void (value = v) };
  const fake = makeFakeStore();
  const deps = {
    getStore: () => fake.store,
    getLlmStore: () => null,
    getHistory: () => null,
    getLlmHistory: () => null,
    dbHealthy: async () => true,
    rings: createRings(),
    sse: createSseHub({ heartbeatMs: 0 }),
    getHub: () => null,
    getHubTimezone: () => setting,
    version: "test",
    tag: null,
    staticDir: null,
  } as unknown as AppDeps;
  return createApp(deps);
}

describe("timezone setting", () => {
  it("defaults to UTC", async () => {
    const res = await request(makeApp(null)).get("/api/v1/settings/timezone");
    expect(res.body).toEqual({ timezone: "UTC" });
  });

  it("saves a valid IANA zone and reads it back", async () => {
    const app = makeApp(null);
    expect((await request(app).put("/api/v1/settings/timezone").send({ timezone: "Europe/Lisbon" })).status).toBe(200);
    expect((await request(app).get("/api/v1/settings/timezone")).body).toEqual({ timezone: "Europe/Lisbon" });
  });

  it("rejects an unknown zone with 400", async () => {
    const app = makeApp(null);
    expect((await request(app).put("/api/v1/settings/timezone").send({ timezone: "Mars/Olympus" })).status).toBe(400);
    expect((await request(app).put("/api/v1/settings/timezone").send({})).status).toBe(400);
    expect((await request(app).get("/api/v1/settings/timezone")).body).toEqual({ timezone: "UTC" });
  });

  it("validates zone names with Intl", () => {
    expect(isValidTimezone("UTC")).toBe(true);
    expect(isValidTimezone("America/New_York")).toBe(true);
    expect(isValidTimezone("")).toBe(false);
    expect(isValidTimezone("Not/AZone")).toBe(false);
  });
});
