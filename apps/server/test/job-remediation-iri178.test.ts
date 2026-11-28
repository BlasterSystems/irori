import request from "supertest";
import { describe, expect, it } from "vitest";
import { jobInfoSchema } from "@irori/core";
import { createApp, type AppDeps } from "../src/app.js";
import { createRings } from "../src/rings.js";
import { createSseHub } from "../src/sse.js";

/** IRI-178: the job view says when the hub is repairing a failed push. */
describe("job view remediation (route)", () => {
  const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
  const row = (n: number, kind: string, status: string) => ({
    id: id(n),
    nodeId: id(9),
    kind,
    status,
    params: { name: "m" },
    progress: null,
    cancelRequestedAt: null,
    exitCode: status === "failed" ? 1 : null,
    createdAt: new Date("2026-11-28T20:54:24Z"),
    startedAt: new Date("2026-11-28T20:54:24Z"),
    finishedAt: status === "running" ? null : new Date("2026-11-28T20:54:25Z"),
  });
  const rows = [row(1, "push", "failed"), row(2, "push", "failed"), row(3, "push", "running"), row(4, "sync-local", "failed")];
  const states: Record<string, unknown> = {
    [id(1)]: { state: "wiring" },
    [id(3)]: { state: "wiring" }, // not failed: never reported
    [id(4)]: { state: "retried", retryJobId: id(3) }, // not a push: never reported
  };
  const app = createApp({
    getStore: () => null,
    getLlmStore: () => null,
    getHistory: () => null,
    getLlmHistory: () => null,
    dbHealthy: async () => true,
    rings: createRings(),
    sse: createSseHub({ heartbeatMs: 0 }),
    getHub: () => null,
    getJobs: () => ({
      get: async (jobId: string) => {
        const found = rows.find((r) => r.id === jobId);
        return found === undefined ? null : { ...found, output: [] };
      },
      listAll: async () => rows.map((r) => ({ ...r, lastLine: null })),
    }),
    getInventory: () => null,
    getPushRemediation: (jobId: string) => states[jobId] ?? null,
    hfQuants: { listQuants: async () => ({}) } as never,
    version: "test",
    tag: null,
    staticDir: null,
  } as unknown as AppDeps);

  it("carries the state on a failed push and nowhere else", async () => {
    const wiring = await request(app).get(`/api/v1/jobs/${id(1)}`).expect(200);
    expect(wiring.body.job.remediation).toEqual({ state: "wiring" });
    expect(jobInfoSchema.parse(wiring.body.job).remediation).toEqual({ state: "wiring" });
    for (const n of [2, 3, 4]) {
      const res = await request(app).get(`/api/v1/jobs/${id(n)}`).expect(200);
      expect(res.body.job).not.toHaveProperty("remediation");
      expect(jobInfoSchema.parse(res.body.job).remediation).toBeUndefined();
    }
  });

  it("lists it on the recent-jobs feed too", async () => {
    const res = await request(app).get("/api/v1/jobs").expect(200);
    expect(res.body.jobs.map((j: { remediation?: unknown }) => j.remediation ?? null)).toEqual([{ state: "wiring" }, null, null, null]);
  });

  it("names the re-run once the hub re-pushed", async () => {
    states[id(1)] = { state: "retried", retryJobId: id(3) };
    const res = await request(app).get(`/api/v1/jobs/${id(1)}`).expect(200);
    expect(jobInfoSchema.parse(res.body.job).remediation).toEqual({ state: "retried", retryJobId: id(3) });
  });
});
