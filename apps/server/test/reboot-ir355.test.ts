import { describe, expect, it } from "vitest";
import request from "supertest";
import { createApp, type AppDeps } from "../src/app.js";
import { createRings } from "../src/rings.js";
import { createSseHub } from "../src/sse.js";
import { makeFakeStore } from "./helpers.js";

/**
 * IR-355: armed node reboot. The critical property: an agent that cannot
 * reboot is refused — the hub never sends it a shutdown instead.
 */

function makeApp(opts: { online?: boolean; capable?: boolean; ack?: { ok: boolean; error: string | null } | null } = {}) {
  const fake = makeFakeStore();
  const online = new Set<string>();
  const reboots: Array<{ nodeId: string; graceS: number; origin: string }> = [];
  const shutdowns: string[] = [];
  const deps: AppDeps = {
    getStore: () => fake.store,
    getLlmStore: () => null,
    getHistory: () => null,
    getLlmHistory: () => null,
    dbHealthy: async () => true,
    rings: createRings(),
    sse: createSseHub({ heartbeatMs: 0 }),
    getHub: () => ({
      online: () => online,
      sendToNode: () => true,
      refreshConfig: async () => true,
      clocks: async () => null,
      setClocks: async () => null,
      isScopeCapable: () => true,
      supportsReboot: () => opts.capable ?? true,
      shutdownNode: async (nodeId) => {
        shutdowns.push(nodeId);
        return { type: "node-shutdown-ack", id: "x", ok: true, error: null };
      },
      rebootNode: async (nodeId, graceS, origin) => {
        reboots.push({ nodeId, graceS, origin });
        const ack = opts.ack === undefined ? { ok: true, error: null } : opts.ack;
        return ack === null ? null : { type: "node-reboot-ack", id: "x", ...ack };
      },
    }),
    hfQuants: { list: async () => [] } as unknown as AppDeps["hfQuants"],
    version: "test",
    tag: null,
    staticDir: null,
  } as AppDeps;
  const app = createApp(deps);
  async function node(): Promise<string> {
    const created = await request(app).post("/api/v1/nodes").send({ name: "dgx4", kind: "spark", role: "standalone", host: "10.0.10.7" });
    const id = created.body.node.id as string;
    if (opts.online !== false) online.add(id);
    return id;
  }
  return { app, node, reboots, shutdowns };
}

async function armAndConfirm(app: ReturnType<typeof makeApp>["app"], id: string) {
  const arm = await request(app).post(`/api/v1/nodes/${id}/reboot`).send({});
  expect(arm.body.armed).toBe(true);
  return request(app).post(`/api/v1/nodes/${id}/reboot`).send({ confirmToken: arm.body.confirmToken, origin: "test-suite" });
}

describe("armed node reboot", () => {
  it("arms, confirms and dispatches a reboot with the origin", async () => {
    const { app, node, reboots, shutdowns } = makeApp();
    const id = await node();
    const res = await armAndConfirm(app, id);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ scheduled: true, graceS: 10 });
    expect(reboots).toEqual([{ nodeId: id, graceS: 10, origin: "test-suite" }]);
    expect(shutdowns).toEqual([]);
  });

  it("refuses an agent too old to reboot — and never powers it off", async () => {
    const { app, node, reboots, shutdowns } = makeApp({ capable: false });
    const id = await node();
    const res = await armAndConfirm(app, id);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("too-old");
    expect(reboots).toEqual([]);
    expect(shutdowns).toEqual([]);
  });

  it("reports an offline node as offline, not too old", async () => {
    const { app, node } = makeApp({ online: false, capable: false });
    const id = await node();
    const res = await armAndConfirm(app, id);
    expect(res.status).toBe(504);
    expect(res.body.code).toBe("offline");
  });

  it("passes an agent-side failure through as 502", async () => {
    const { app, node } = makeApp({ ack: { ok: false, error: "systemctl missing" } });
    const id = await node();
    const res = await armAndConfirm(app, id);
    expect(res.status).toBe(502);
    expect(res.body.error).toBe("systemctl missing");
  });

  it("a shutdown token cannot confirm a reboot (separate armed maps)", async () => {
    const { app, node, reboots, shutdowns } = makeApp();
    const id = await node();
    const armShutdown = await request(app).post(`/api/v1/nodes/${id}/shutdown`).send({});
    const res = await request(app).post(`/api/v1/nodes/${id}/reboot`).send({ confirmToken: armShutdown.body.confirmToken });
    expect(res.status).toBe(409);
    expect(reboots).toEqual([]);
    expect(shutdowns).toEqual([]);
  });

  it("rejects a replayed token", async () => {
    const { app, node } = makeApp();
    const id = await node();
    const arm = await request(app).post(`/api/v1/nodes/${id}/reboot`).send({});
    await request(app).post(`/api/v1/nodes/${id}/reboot`).send({ confirmToken: arm.body.confirmToken });
    const replay = await request(app).post(`/api/v1/nodes/${id}/reboot`).send({ confirmToken: arm.body.confirmToken });
    expect(replay.status).toBe(409);
  });
});
