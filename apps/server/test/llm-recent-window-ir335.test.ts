import { describe, expect, it } from "vitest";
import request from "supertest";
import { createApp, type AppDeps } from "../src/app.js";
import { createRings } from "../src/rings.js";
import { createSseHub } from "../src/sse.js";
import { makeFakeStore } from "./helpers.js";

/** IR-335: /llm/recent accepts the hero's 30 m tier — windowSec up to 1800,
 *  still bounded, so a wide read can never outrun the 900-pass ring. */

function appWithRings() {
  const fake = makeFakeStore();
  const deps: AppDeps = {
    getStore: () => fake.store,
    getLlmStore: () => null,
    getHistory: () => null,
    getLlmHistory: () => null,
    getJobs: () => null,
    getSetups: () => null,
    getBench: () => null,
    getAnalytics: () => null,
    getCleanup: () => null,
    getUsage: () => null,
    getUsageClients: () => null,
    getDownloads: () => null,
    dbHealthy: async () => true,
    rings: createRings(),
    sse: createSseHub({ heartbeatMs: 0 }),
    getHub: () => null,
    version: "test",
    tag: null,
    staticDir: null,
  };
  return { app: createApp(deps), fake };
}

describe("GET /api/v1/nodes/:id/llm/recent", () => {
  it("accepts the 30 m tier and still bounds the window", async () => {
    const { app, fake } = appWithRings();
    const { id } = await fake.store.create({ name: "dgx1", kind: "spark", role: "head", host: "dgx1.lan" });
    expect((await request(app).get(`/api/v1/nodes/${id}/llm/recent?windowSec=1800`)).status).toBe(200);
    expect((await request(app).get(`/api/v1/nodes/${id}/llm/recent?windowSec=1801`)).status).toBe(400);
    expect((await request(app).get(`/api/v1/nodes/${id}/llm/recent?windowSec=5`)).status).toBe(200);
    expect((await request(app).get(`/api/v1/nodes/${id}/llm/recent?windowSec=abc`)).status).toBe(400);
    expect((await request(app).get(`/api/v1/nodes/${id}/llm/recent?windowSec=1801`)).body).toEqual({
      error: "windowSec must be between 5 and 1800",
    });
  });

  it("answers 404 for an unknown node before touching the ring", async () => {
    const { app } = appWithRings();
    const res = await request(app).get("/api/v1/nodes/00000000-0000-4000-8000-0000000000aa/llm/recent?windowSec=1800");
    expect(res.status).toBe(404);
  });
});
