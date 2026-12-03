import { describe, expect, it } from "vitest";
import request from "supertest";
import type { WolSetResultMsg } from "@irori/core";
import { createApp, type AppDeps } from "../src/app.js";
import { createRings } from "../src/rings.js";
import { createSseHub } from "../src/sse.js";
import { makeFakeStore } from "./helpers.js";

/** IR-354: POST /nodes/:id/wol — enable Wake-on-LAN through the agent. */

const wol = { iface: "enP7s7", mac: "74:67:5f:78:8c:21", supports: "pumbg", wakeOn: "g", persistent: true, sampledAtMs: 1 };

function makeApp(opts: { online?: boolean; capable?: boolean; reply?: Omit<WolSetResultMsg, "type" | "id"> | null } = {}) {
  const fake = makeFakeStore();
  const online = new Set<string>();
  const noted: Array<[string, string, string]> = [];
  let sets = 0;
  const deps = {
    getStore: () => fake.store,
    getLlmStore: () => null,
    getHistory: () => null,
    getLlmHistory: () => null,
    dbHealthy: async () => true,
    rings: createRings(),
    sse: createSseHub({ heartbeatMs: 0 }),
    getReportedWol: () => ({ macFor: async () => null, note: async (n: string, i: string, m: string) => void noted.push([n, i, m]) }),
    getHub: () => ({
      online: () => online,
      supportsWolSet: () => opts.capable ?? true,
      setWol: async () => {
        sets += 1;
        const r = opts.reply === undefined ? { ok: true, error: null, wol } : opts.reply;
        return r === null ? null : { type: "wol-set-result", id: "x", ...r };
      },
    }),
    version: "test",
    tag: null,
    staticDir: null,
  } as unknown as AppDeps;
  const app = createApp(deps);
  return {
    app,
    noted,
    sets: () => sets,
    async node() {
      const created = await request(app).post("/api/v1/nodes").send({ name: "dgx4", kind: "spark", role: "standalone", host: "10.0.10.7" });
      const id = created.body.node.id as string;
      if (opts.online !== false) online.add(id);
      return id;
    },
  };
}

describe("POST /nodes/:id/wol", () => {
  it("enables Wake-on-LAN and records the reported MAC", async () => {
    const t = makeApp();
    const id = await t.node();
    const res = await request(t.app).post(`/api/v1/nodes/${id}/wol`).send({});
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, wol });
    expect(t.noted).toEqual([[id, "enP7s7", "74:67:5f:78:8c:21"]]);
  });

  it("refuses an agent without the capability with 409 too-old", async () => {
    const t = makeApp({ capable: false });
    const id = await t.node();
    const res = await request(t.app).post(`/api/v1/nodes/${id}/wol`).send({});
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("too-old");
    expect(t.sets()).toBe(0);
  });

  it("answers 504 offline for an offline node", async () => {
    const t = makeApp({ online: false });
    const id = await t.node();
    const res = await request(t.app).post(`/api/v1/nodes/${id}/wol`).send({});
    expect(res.status).toBe(504);
    expect(res.body.code).toBe("offline");
  });

  it("passes the agent's failure and read-back state through as 502", async () => {
    const t = makeApp({ reply: { ok: false, error: "Operation not supported", wol: { ...wol, wakeOn: "d" } } });
    const id = await t.node();
    const res = await request(t.app).post(`/api/v1/nodes/${id}/wol`).send({});
    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({ code: "failed", error: "Operation not supported", wol: { wakeOn: "d" } });
  });

  it("answers 504 when the agent does not reply", async () => {
    const t = makeApp({ reply: null });
    const id = await t.node();
    const res = await request(t.app).post(`/api/v1/nodes/${id}/wol`).send({});
    expect(res.status).toBe(504);
  });
});
