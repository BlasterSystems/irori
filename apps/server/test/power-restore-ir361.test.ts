import { describe, expect, it } from "vitest";
import request from "supertest";
import type { PowerEvent, PowerRestore, SetupInfo } from "@irori/core";
import { createApp, type AppDeps } from "../src/app.js";
import { createPowerRestore, RESTORE_TTL_MS, RUNNING_GRACE_MS } from "../src/power-restore.js";
import type { JsonSetting } from "../src/power-settings.js";
import { createRings } from "../src/rings.js";
import { createSseHub } from "../src/sse.js";
import { makeFakeStore } from "./helpers.js";

/** IR-361 (ADR-0030): serving restore after a power cycle. */

const HEAD = "11111111-1111-4111-8111-111111111111";
const WORKER = "22222222-2222-4222-8222-222222222222";
const OTHER = "33333333-3333-4333-8333-333333333333";
const S1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const S2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const S3 = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

function setup(id: string, name: string, status: SetupInfo["status"], head: string, workers: string[] = []): SetupInfo {
  return { id, name, status, headNodeId: head, nodes: workers.map((nodeId) => ({ nodeId, role: "worker" })) } as unknown as SetupInfo;
}

function harness(initial: SetupInfo[], opts: { failStart?: string } = {}) {
  let t = 1_000_000;
  const setups = new Map(initial.map((s) => [s.id, s]));
  let stored: PowerRestore = {};
  const setting: JsonSetting<PowerRestore> = { get: async () => structuredClone(stored), set: async (v) => void (stored = structuredClone(v)) };
  const online = new Set([HEAD, WORKER, OTHER]);
  const started: string[] = [];
  const events: PowerEvent[] = [];
  const svc = createPowerRestore({
    setting,
    listSetups: async () => [...setups.values()],
    startSetup: async (id) => {
      if (id === opts.failStart) throw new Error("head agent did not acknowledge the start");
      started.push(id);
      setups.set(id, { ...setups.get(id)!, status: "starting" });
    },
    online: () => online,
    emit: (e) => events.push(e),
    now: () => t,
  });
  return {
    svc,
    started,
    events,
    stored: () => stored,
    advance: (ms: number) => void (t += ms),
    setStatus: (id: string, status: SetupInfo["status"]) => setups.set(id, { ...setups.get(id)!, status }),
    down: (...ids: string[]) => ids.forEach((id) => online.delete(id)),
    up: (...ids: string[]) =>
      ids.forEach((id) => {
        online.add(id);
        svc.noteOnline(id);
      }),
  };
}

describe("serving restore", () => {
  it("records only running or starting setups on the affected nodes", async () => {
    const h = harness([setup(S1, "glm", "running", HEAD), setup(S2, "qwen", "stopped", HEAD), setup(S3, "ds", "running", OTHER)]);
    await h.svc.record([HEAD]);
    expect(Object.keys(h.stored())).toEqual([S1]);
  });

  it("restarts a recorded setup once its node is back and the stale status cleared", async () => {
    const h = harness([setup(S1, "glm", "running", HEAD)]);
    await h.svc.record([HEAD]);
    h.down(HEAD);
    h.advance(60_000);
    await h.svc.tryRestore();
    expect(h.started).toEqual([]);
    h.up(HEAD);
    await h.svc.tryRestore(); // row still says running (stale): wait for the driver poll
    expect(h.started).toEqual([]);
    h.setStatus(S1, "stopped"); // driver truth corrected it
    await h.svc.tryRestore();
    expect(h.started).toEqual([S1]);
    expect(h.events.map((e) => e.kind)).toEqual(["restore-started"]);
    expect(h.stored()).toEqual({});
  });

  it("waits for every node of a cluster setup", async () => {
    const h = harness([setup(S1, "glm-tp2", "running", HEAD, [WORKER])]);
    await h.svc.record([HEAD, WORKER]);
    h.down(HEAD, WORKER);
    h.advance(60_000);
    h.up(HEAD);
    h.setStatus(S1, "failed");
    await h.svc.tryRestore();
    expect(h.started).toEqual([]);
    h.up(WORKER);
    await h.svc.tryRestore();
    expect(h.started).toEqual([S1]);
  });

  it("does not restart a node that never went down (no hello since the record)", async () => {
    const h = harness([setup(S1, "glm", "running", HEAD)]);
    h.svc.noteOnline(HEAD);
    h.advance(1_000);
    await h.svc.record([HEAD]);
    h.setStatus(S1, "stopped");
    await h.svc.tryRestore();
    expect(h.started).toEqual([]);
  });

  it("drops the record when the setup is genuinely running after the grace", async () => {
    const h = harness([setup(S1, "glm", "running", HEAD)]);
    await h.svc.record([HEAD]);
    h.advance(60_000);
    h.up(HEAD);
    h.advance(RUNNING_GRACE_MS);
    await h.svc.tryRestore();
    expect(h.started).toEqual([]);
    expect(h.stored()).toEqual({});
  });

  it("drops records older than 24 h without starting anything", async () => {
    const h = harness([setup(S1, "glm", "running", HEAD)]);
    await h.svc.record([HEAD]);
    h.down(HEAD);
    h.advance(RESTORE_TTL_MS + 1);
    h.up(HEAD);
    h.setStatus(S1, "stopped");
    await h.svc.tryRestore();
    expect(h.started).toEqual([]);
    expect(h.events[0]).toMatchObject({ kind: "restore-failed" });
    expect(h.stored()).toEqual({});
  });

  it("reports a failed start and still restores the others", async () => {
    const h = harness([setup(S1, "glm", "running", HEAD), setup(S2, "qwen", "running", HEAD)], { failStart: S1 });
    await h.svc.record([HEAD]);
    h.down(HEAD);
    h.advance(60_000);
    h.up(HEAD);
    h.setStatus(S1, "stopped");
    h.setStatus(S2, "stopped");
    await h.svc.tryRestore();
    expect(h.started).toEqual([S2]);
    expect(h.events.find((e) => e.kind === "restore-failed")!.summary).toContain("glm");
    expect(h.stored()).toEqual({});
  });
});

describe("review fixes", () => {
  it("forgets a node that did not go down, so a later stop is not undone (SHOULD 5)", async () => {
    const h = harness([setup(S1, "glm", "running", HEAD)]);
    await h.svc.record([HEAD]);
    await h.svc.forget([HEAD]); // the scheduled shutdown was refused
    h.advance(60_000);
    h.setStatus(S1, "stopped"); // operator stops it the next morning
    h.up(HEAD); // agent reconnects later
    await h.svc.tryRestore();
    expect(h.started).toEqual([]);
    expect(h.stored()).toEqual({});
  });

  it("forgets a setup the operator stopped through the API (SHOULD 5)", async () => {
    const h = harness([setup(S1, "glm", "running", HEAD)]);
    await h.svc.record([HEAD]);
    await h.svc.forgetSetup(S1);
    expect(h.stored()).toEqual({});
  });

  it("waits only for the power-cycled members of a cluster setup (SHOULD 6)", async () => {
    // Worker stays up (hub host / skipped); only the head is restarted.
    const h = harness([setup(S1, "glm-tp2", "running", HEAD, [WORKER])]);
    await h.svc.record([HEAD]);
    h.down(HEAD);
    h.advance(60_000);
    h.up(HEAD);
    h.setStatus(S1, "failed");
    await h.svc.tryRestore();
    expect(h.started).toEqual([S1]);
  });

  it("merges per-node records when a cluster's nodes go down on separate ticks", async () => {
    const h = harness([setup(S1, "glm-tp2", "running", HEAD, [WORKER])]);
    await h.svc.record([HEAD]);
    h.advance(5 * 60_000);
    await h.svc.record([WORKER]);
    expect(Object.keys(h.stored()[S1]!.cycled).sort()).toEqual([HEAD, WORKER].sort());
    h.down(HEAD, WORKER);
    h.advance(60_000);
    h.up(HEAD);
    h.setStatus(S1, "stopped");
    await h.svc.tryRestore();
    expect(h.started).toEqual([]);
    h.up(WORKER);
    await h.svc.tryRestore();
    expect(h.started).toEqual([S1]);
  });
});

describe("restore races (review R1)", () => {
  it("an operator stop during a slow restore pass is never undone", async () => {
    let t = 1_000_000;
    let stored: PowerRestore = {};
    const setting: JsonSetting<PowerRestore> = { get: async () => structuredClone(stored), set: async (v) => void (stored = structuredClone(v)) };
    const setups = new Map([
      [S1, setup(S1, "glm", "running", HEAD)],
      [S2, setup(S2, "qwen", "running", HEAD)],
    ]);
    const online = new Set([HEAD]);
    const started: string[] = [];
    let releaseStart: () => void = () => {};
    const svc = createPowerRestore({
      setting,
      listSetups: async () => [...setups.values()],
      startSetup: async (id) => {
        started.push(id);
        await new Promise<void>((r) => (releaseStart = r)); // a 15 s ack, held open
      },
      online: () => online,
      emit: () => {},
      now: () => t,
    });
    await svc.record([HEAD]);
    t += 60_000;
    svc.noteOnline(HEAD);
    setups.set(S2, { ...setups.get(S2)!, status: "stopped" }); // S1 still a stale "running"
    const pass = svc.tryRestore();
    await new Promise((r) => setTimeout(r, 10));
    expect(started).toEqual([S2]);
    await svc.forgetSetup(S1); // operator stops S1 while S2's start is pending
    releaseStart();
    await pass;
    expect(stored[S1]).toBeUndefined(); // not written back
    setups.set(S1, { ...setups.get(S1)!, status: "stopped" });
    await svc.tryRestore();
    expect(started).toEqual([S2]);
  });
});

describe("fleet routes and restore", () => {
  function app(recorded: string[][]) {
    const fake = makeFakeStore();
    const online = new Set<string>();
    const deps = {
      getStore: () => fake.store,
      getLlmStore: () => null,
      getHistory: () => null,
      getLlmHistory: () => null,
      dbHealthy: async () => true,
      rings: createRings(),
      sse: createSseHub({ heartbeatMs: 0 }),
      getPowerRestore: () => ({ record: async (ids: readonly string[]) => void recorded.push([...ids]), forget: async () => {}, forgetSetup: async () => {} }),
      getHub: () => ({
        online: () => online,
        supportsReboot: () => true,
        shutdownNode: async () => ({ type: "node-shutdown-ack", id: "x", ok: true, error: null }),
        rebootNode: async () => ({ type: "node-reboot-ack", id: "x", ok: true, error: null }),
      }),
      version: "test",
      tag: null,
      staticDir: null,
    } as unknown as AppDeps;
    return { app: createApp(deps), online };
  }

  it("Restart all records serving setups; Shut down all does not", async () => {
    const recorded: string[][] = [];
    const t = app(recorded);
    const created = await request(t.app).post("/api/v1/nodes").send({ name: "dgx1", kind: "spark", role: "standalone", host: "10.99.0.4" });
    t.online.add(created.body.node.id);
    for (const action of ["shutdown", "reboot"]) {
      const arm = await request(t.app).post(`/api/v1/fleet/power/${action}`).send({});
      await request(t.app).post(`/api/v1/fleet/power/${action}`).send({ confirmToken: arm.body.confirmToken });
    }
    expect(recorded).toEqual([[created.body.node.id]]);
  });
});
