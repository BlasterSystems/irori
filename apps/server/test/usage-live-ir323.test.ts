import { describe, expect, it } from "vitest";
import request from "supertest";
import { createApp, type AppDeps } from "../src/app.js";
import { createRings } from "../src/rings.js";
import { createSseHub } from "../src/sse.js";
import { liveFromRow, type UsageStore } from "../src/usage-store.js";
import { makeFakeStore } from "./helpers.js";

/** IR-323: short-window live KPIs over raw rows. */

describe("liveFromRow", () => {
  it("maps a row and computes the endpoint aggregate", () => {
    const out = liveFromRow(
      {
        requests: 4,
        errors: 1,
        timed: 3,
        ttft_p50: 120,
        ttft_p95: 480,
        prompt_tokens: 1000,
        completion_tokens: 600,
        cached_tokens: 250,
        decode_per_stream: 42.5,
      },
      60,
      1_700_000_060_000,
    );
    expect(out).toEqual({
      windowSec: 60,
      since: new Date(1_700_000_000_000).toISOString(),
      requests: 4,
      errors: 1,
      timedRequests: 3,
      ttftP50Ms: 120,
      ttftP95Ms: 480,
      decodeTpsPerStream: 42.5,
      decodeTpsTotal: 10,
      promptTokens: 1000,
      completionTokens: 600,
      cachedTokens: 250,
    });
  });

  it("returns nulls, never zeros, for an empty window", () => {
    const out = liveFromRow({}, 60);
    expect(out.requests).toBe(0);
    expect(out.ttftP50Ms).toBeNull();
    expect(out.ttftP95Ms).toBeNull();
    expect(out.decodeTpsPerStream).toBeNull();
    expect(out.decodeTpsTotal).toBeNull();
  });

  it("does not invent a decode rate from zero completion tokens", () => {
    const out = liveFromRow({ requests: 2, completion_tokens: 0, decode_per_stream: 12 }, 60);
    expect(out.decodeTpsTotal).toBeNull();
    expect(out.decodeTpsPerStream).toBe(12);
  });
});

function appWithLive(live: UsageStore["live"] | null) {
  const fake = makeFakeStore();
  const store: UsageStore = {
    insertBatch: async () => 0,
    overview: async () => {
      throw new Error("unused");
    },
    live: live ?? (async () => {
      throw new Error("unused");
    }),
    cost: async () => {
      throw new Error("unused");
    },
    requests: async () => ({ total: 0, rows: [] }),
    requestById: async () => null,
    requestTrace: async () => null,
    errorGroups: async () => ({ range: "24h", groups: [] }),
    models: async () => ({ range: "24h", models: [], series: [] }),
    agents: async () => ({ range: "24h", groups: [] }),
    retries: async () => ({ range: "24h", groups: [] }),
    tools: async () => ({ range: "24h", tools: [], series: [] }),
    pruneRaw: async () => 0,
    pruneBuckets: async () => 0,
  };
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
    getUsage: () => store,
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
  return createApp(deps);
}

describe("GET /api/v1/usage/live", () => {
  it("defaults to 60 s and forwards node/model filters", async () => {
    const calls: Array<{ windowSec: number; nodeId?: string; model?: string }> = [];
    const app = appWithLive(async (q) => {
      calls.push(q);
      return liveFromRow({ requests: 1, completion_tokens: 60, decode_per_stream: 30 }, q.windowSec);
    });
    const nodeId = "00000000-0000-4000-8000-0000000000aa";
    const res = await request(app).get(`/api/v1/usage/live?nodeId=${nodeId}&model=deepseek`);
    expect(res.status).toBe(200);
    expect(calls).toEqual([{ windowSec: 60, nodeId, model: "deepseek" }]);
    expect(res.body.decodeTpsTotal).toBe(1);
  });

  it("honours an explicit window and bounds it", async () => {
    const app = appWithLive(async (q) => liveFromRow({}, q.windowSec));
    expect((await request(app).get("/api/v1/usage/live?windowSec=300")).status).toBe(200);
    expect((await request(app).get("/api/v1/usage/live?windowSec=5")).status).toBe(400);
    expect((await request(app).get("/api/v1/usage/live?windowSec=7200")).status).toBe(400);
    expect((await request(app).get("/api/v1/usage/live?windowSec=abc")).status).toBe(400);
  });

  it("rejects a malformed node id", async () => {
    const app = appWithLive(async (q) => liveFromRow({}, q.windowSec));
    expect((await request(app).get("/api/v1/usage/live?nodeId=nope")).status).toBe(400);
  });
});
