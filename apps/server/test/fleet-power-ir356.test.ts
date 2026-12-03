import { describe, expect, it } from "vitest";
import request from "supertest";
import { createApp, type AppDeps } from "../src/app.js";
import { createRings } from "../src/rings.js";
import { createSseHub } from "../src/sse.js";
import { fleetTargets, hubNodesFromEnv, isHubHost } from "../src/fleet-power.js";
import { makeFakeStore } from "./helpers.js";

/** IR-356: fleet-wide shutdown/reboot routes and target selection. */

function makeApp(opts: { offline?: string[]; noReboot?: string[] } = {}) {
  const fake = makeFakeStore();
  const ids: Record<string, string> = {};
  const online = new Set<string>();
  const sent: Array<[string, string]> = [];
  const deps = {
    getStore: () => fake.store,
    getLlmStore: () => null,
    getHistory: () => null,
    getLlmHistory: () => null,
    dbHealthy: async () => true,
    rings: createRings(),
    sse: createSseHub({ heartbeatMs: 0 }),
    getHub: () => ({
      online: () => online,
      supportsReboot: (id: string) => !(opts.noReboot ?? []).some((n) => ids[n] === id),
      supportsWolSet: (id: string) => !(opts.noReboot ?? []).some((n) => ids[n] === id),
      supportsTimedWake: () => true,
      shutdownNode: async (id: string) => {
        if (!online.has(id)) return null;
        sent.push(["shutdown", id]);
        return { type: "node-shutdown-ack", id: "x", ok: true, error: null };
      },
      rebootNode: async (id: string) => {
        sent.push(["reboot", id]);
        return { type: "node-reboot-ack", id: "x", ok: true, error: null };
      },
    }),
    version: "test",
    tag: null,
    staticDir: null,
  } as unknown as AppDeps;
  const app = createApp(deps);
  async function add(name: string, kind: string, host: string): Promise<string> {
    const created = await request(app).post("/api/v1/nodes").send({ name, kind, role: "standalone", host });
    const id = created.body.node.id as string;
    ids[name] = id;
    if (!(opts.offline ?? []).includes(name)) online.add(id);
    return id;
  }
  return { app, add, sent, ids, rings: (deps as unknown as { rings: ReturnType<typeof createRings> }).rings };
}

describe("fleet power routes", () => {
  it("arms with the exact Spark list, then dispatches only to it", async () => {
    const t = makeApp();
    const a = await t.add("dgx1", "spark", "10.99.0.4");
    const b = await t.add("dgx2", "spark", "10.99.0.5");
    await t.add("nas", "nas", "10.99.0.26");
    const arm = await request(t.app).post("/api/v1/fleet/power/shutdown").send({});
    expect(arm.status).toBe(200);
    expect(arm.body.nodes.map((n: { id: string }) => n.id).sort()).toEqual([a, b].sort());
    // A Spark added after arming is not part of the armed list.
    const late = await t.add("dgx3", "spark", "10.99.0.6");
    const res = await request(t.app).post("/api/v1/fleet/power/shutdown").send({ confirmToken: arm.body.confirmToken, origin: "test" });
    expect(res.status).toBe(200);
    expect(res.body.results.map((r: { status: string }) => r.status)).toEqual(["scheduled", "scheduled"]);
    expect(t.sent.map(([, id]) => id)).not.toContain(late);
    expect(t.sent.every(([action]) => action === "shutdown")).toBe(true);
  });

  it("reports offline nodes as offline, not failed", async () => {
    const t = makeApp({ offline: ["dgx2"] });
    await t.add("dgx1", "spark", "10.99.0.4");
    await t.add("dgx2", "spark", "10.99.0.5");
    const arm = await request(t.app).post("/api/v1/fleet/power/shutdown").send({});
    const res = await request(t.app).post("/api/v1/fleet/power/shutdown").send({ confirmToken: arm.body.confirmToken });
    const byName = Object.fromEntries(res.body.results.map((r: { name: string; status: string }) => [r.name, r.status]));
    expect(byName).toEqual({ dgx1: "scheduled", dgx2: "offline" });
  });

  it("restart-all marks agents without the capability too-old and never shuts them down", async () => {
    const t = makeApp({ noReboot: ["dgx2"] });
    await t.add("dgx1", "spark", "10.99.0.4");
    const old = await t.add("dgx2", "spark", "10.99.0.5");
    const arm = await request(t.app).post("/api/v1/fleet/power/reboot").send({});
    expect(arm.body.nodes.find((n: { id: string }) => n.id === old).canReboot).toBe(false);
    const res = await request(t.app).post("/api/v1/fleet/power/reboot").send({ confirmToken: arm.body.confirmToken });
    const byName = Object.fromEntries(res.body.results.map((r: { name: string; status: string }) => [r.name, r.status]));
    expect(byName).toEqual({ dgx1: "scheduled", dgx2: "too-old" });
    expect(t.sent).toEqual([["reboot", t.ids.dgx1]]);
  });

  it("rejects a stale, replayed or wrong-action token with 409", async () => {
    const t = makeApp();
    await t.add("dgx1", "spark", "10.99.0.4");
    const arm = await request(t.app).post("/api/v1/fleet/power/shutdown").send({});
    const wrong = await request(t.app).post("/api/v1/fleet/power/reboot").send({ confirmToken: arm.body.confirmToken });
    expect(wrong.status).toBe(409);
    await request(t.app).post("/api/v1/fleet/power/shutdown").send({ confirmToken: arm.body.confirmToken });
    const replay = await request(t.app).post("/api/v1/fleet/power/shutdown").send({ confirmToken: arm.body.confirmToken });
    expect(replay.status).toBe(409);
    expect((await request(t.app).post("/api/v1/fleet/power/shutdown").send({ confirmToken: "nope" })).status).toBe(409);
  });

  it("narrows to nodeIds, and 409s when no Spark is left", async () => {
    const t = makeApp();
    const a = await t.add("dgx1", "spark", "10.99.0.4");
    await t.add("dgx2", "spark", "10.99.0.5");
    const nas = await t.add("nas", "nas", "10.99.0.26");
    const arm = await request(t.app).post("/api/v1/fleet/power/reboot").send({ nodeIds: [a] });
    expect(arm.body.nodes.map((n: { id: string }) => n.id)).toEqual([a]);
    const none = await request(t.app).post("/api/v1/fleet/power/reboot").send({ nodeIds: [nas] });
    expect(none.status).toBe(409);
  });

  it("404s an unknown action", async () => {
    const t = makeApp();
    expect((await request(t.app).post("/api/v1/fleet/power/hibernate").send({})).status).toBe(404);
  });
});

describe("fleet targets", () => {
  const local = new Set(["10.0.10.9", "127.0.0.1"]);
  const resolve = async (h: string) => (h === "hub.lan" ? ["10.0.10.9"] : h === "dgx4.lan" ? ["10.0.10.7"] : []);

  it("excludes the node the hub runs on, by IP or by name", async () => {
    expect(await isHubHost("10.0.10.9", local, resolve)).toBe(true);
    expect(await isHubHost("hub.lan", local, resolve)).toBe(true);
    expect(await isHubHost("dgx4.lan", local, resolve)).toBe(false);
    expect(await isHubHost("unresolvable", local, resolve)).toBe(false);
  });

  it("treats every loopback address as the hub's host (review BLOCK 2: 127.0.1.1 hostnames)", async () => {
    const res = async (h: string) => (h === "flux" ? ["127.0.1.1"] : []);
    expect(await isHubHost("flux", new Set(["10.0.10.9"]), res)).toBe(true);
    expect(await isHubHost("::1", new Set(), res)).toBe(true);
  });

  it("leaves out a node whose host name does not resolve (fail closed)", async () => {
    const { targets, excluded } = await fleetTargets([{ id: "a", name: "ghost", kind: "spark", enabled: true, host: "ghost.lan" }], { local, resolve });
    expect(targets).toEqual([]);
    expect(excluded).toEqual([{ id: "a", name: "ghost", reason: "unresolved" }]);
  });

  it("honours IRORI_HUB_NODES by id or name (containers cannot detect their host)", async () => {
    const nodes = [
      { id: "a", name: "dgx1", kind: "spark", enabled: true, host: "dgx4.lan" },
      { id: "b", name: "dgx2", kind: "spark", enabled: true, host: "dgx4.lan" },
    ];
    const { targets, excluded } = await fleetTargets(nodes, { local, resolve, hubNodes: hubNodesFromEnv(" b , other ") });
    expect(targets.map((t) => t.id)).toEqual(["a"]);
    expect(excluded).toEqual([{ id: "b", name: "dgx2", reason: "hub-host" }]);
  });

  it("keeps enabled Sparks only", async () => {
    const nodes = [
      { id: "a", name: "dgx1", kind: "spark", enabled: true, host: "dgx4.lan" },
      { id: "b", name: "dgx2", kind: "spark", enabled: false, host: "10.0.10.5" },
      { id: "c", name: "nas", kind: "nas", enabled: true, host: "10.0.10.26" },
      { id: "d", name: "hubspark", kind: "spark", enabled: true, host: "hub.lan" },
    ];
    const { targets, excluded } = await fleetTargets(nodes, { local, resolve });
    expect(targets).toEqual([{ id: "a", name: "dgx1" }]);
    expect(excluded).toEqual([{ id: "d", name: "hubspark", reason: "hub-host" }]);
  });
});

describe("GET /fleet/power (IR-357)", () => {
  it("lists enabled Sparks with capabilities and the latest Wake-on-LAN reading", async () => {
    const t = makeApp({ offline: ["dgx2"], noReboot: ["dgx2"] });
    const a = await t.add("dgx1", "spark", "10.99.0.4");
    const b = await t.add("dgx2", "spark", "10.99.0.5");
    await t.add("nas", "nas", "10.99.0.26");
    const wol = { iface: "enP7s7", mac: "74:67:5f:78:8c:21", supports: "pumbg", wakeOn: "g", persistent: true, sampledAtMs: 1 };
    t.rings.push(a, { wol } as never);
    const res = await request(t.app).get("/api/v1/fleet/power");
    expect(res.status).toBe(200);
    const byId = Object.fromEntries(res.body.nodes.map((n: { id: string }) => [n.id, n]));
    expect(Object.keys(byId).sort()).toEqual([a, b].sort());
    expect(byId[a]).toMatchObject({ name: "dgx1", online: true, canReboot: true, canSetWol: true, wol, excluded: null });
    expect(byId[b]).toMatchObject({ name: "dgx2", online: false, canReboot: false, canSetWol: false, wol: null });
  });
});
