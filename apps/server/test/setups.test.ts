import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, inArray, sql } from "drizzle-orm";
import { createDbHandle, createNodeStore, nodes, setups, type DbHandle, type NodeRecord, type NodeStore } from "@irori/db";
import { createRings, type Rings } from "../src/rings.js";
import { createSseHub, type SseHub } from "../src/sse.js";
import {
  createSetupsService,
  SetupBusyError,
  SetupInvalidError,
  SetupOfflineError,
  SetupStartError,
  type SetupsService,
  type SetupsServiceDeps,
} from "../src/setups-service.js";
import { makeLlmPort } from "./helpers.js";
import { STORE_LINK_HIDDEN_REASON, type InventoryStore, type Topology } from "@irori/core";

/**
 * Requires a REAL Postgres (ADR-0002 — no :memory: exists for postgres.js).
 * Same convention as packages/db: IRORI_TEST_DATABASE_URL must point at a
 * DISPOSABLE database. CI starts a Postgres service container for this suite.
 */
const url = process.env.IRORI_TEST_DATABASE_URL;
const d = url ? describe : describe.skip;

/** IRI-185: the ADR-0002 key the service seals setup bearer tokens with. */
const TEST_ENCRYPTION_KEY = "b".repeat(64);

interface FakeJobView {
  id: string;
  nodeId: string;
  kind: string;
  status: "running";
}

interface Harness {
  service: SetupsService;
  sent: Array<{ nodeId: string; msg: Record<string, unknown> }>;
  refreshed: string[];
  online: Set<string>;
  created: FakeJobView[];
  holders: Map<string, Set<string>>;
  catalog: Map<string, { name: string; repository: string; runtime: string; bytes: number }>;
  /** IRI-173: per-node inventory store views (absent = no report). */
  storeViews: Map<string, InventoryStore>;
  /** IRI-175: the modelctl version every node reports for its sync user. */
  pin: { value: string | null };  /** IRI-178: job ids the service asked to cancel. */
  canceled: string[];
  /** IRI-178: push job ids the hub is repairing right now. */
  repairing: Set<string>;
  /** IRI-177: fabric cabling — "mesh" (every pair), explicit pairs, or null (no topology). */
  fabric: { value: "mesh" | Array<[string, string]> | null };
  /** IRI-184: nodes whose agent hello reported `scriptArgs`. */
  scriptArgs: Set<string>;
  /** IRI-189/191: nodes whose agent hello reported `provenance`. */
  provenance: Set<string>;
  /** The deps the service was built with, to build variants of it. */
  deps: SetupsServiceDeps;
}

function makeHarness(db: DbHandle["db"], rings: Rings, sse: Pick<SseHub, "send">, store: NodeStore, owned: () => string[]): Harness {
  const sent: Array<{ nodeId: string; msg: Record<string, unknown> }> = [];
  const refreshed: string[] = [];
  const online = new Set<string>();
  const created: FakeJobView[] = [];
  const holders = new Map<string, Set<string>>();
  const catalog = new Map<string, { name: string; repository: string; runtime: string; bytes: number }>();
  const storeViews = new Map<string, InventoryStore>();
  const pin: { value: string | null } = { value: null };
  const fabric: Harness["fabric"] = { value: "mesh" };
  const repairing = new Set<string>();
  const canceled: string[] = [];
  const scriptArgs = new Set<string>();
  const provenance = new Set<string>();
  const fakeTopology = async (): Promise<Pick<Topology, "links" | "switches" | "nodes">> => {
    if (fabric.value === null) throw new Error("no topology");
    const all = await myNodes();
    const pairs: Array<[string, string]> =
      fabric.value === "mesh" ? all.flatMap((x, i) => all.slice(i + 1).map((y): [string, string] => [x.id, y.id])) : fabric.value;
    const ep = (nodeId: string, ip: string) => ({ nodeId, iface: "enp1s0f0np0", ip, mac: null, mtu: null, speedMbps: null, operState: "up", rdma: null });
    return {
      nodes: all.map((n) => ({ id: n.id, name: n.name, online: true, role: "standalone" as const, clusterIds: [], fabricIfaces: 2, hostOnFabric: false })),
      switches: [],
      links: pairs.map(([x, y], i) => ({
        id: `${x}|${y}`, a: x, b: y, medium: "roce" as const, speedMbps: null, lanesUp: 1,
        lanes: [{ a: ep(x, `10.100.${i}.1`), b: ep(y, `10.100.${i}.2`), subnet: `10.100.${i}.0/24`, evidence: "confirmed" as const, up: true, probe: null }],
      })),
    };
  };

  // The disposable DB may carry rows from other runs/suites — only our own
  // nodes are visible to the service.
  const myNodes = async (): Promise<NodeRecord[]> => {
    const mine = new Set(owned());
    return (await store.list()).filter((n) => mine.has(n.id));
  };

  const deps: SetupsServiceDeps = {
    db,
    rings,
    sse,
    getNode: async (id) => (await store.get(id)) ?? null,
    getNodes: () => myNodes(),
    online: () => online,
    sendToNode: (nodeId, msg) => {
      sent.push({ nodeId, msg: msg as Record<string, unknown> });
      return true;
    },
    refreshNodeConfig: async (nodeId) => {
      refreshed.push(nodeId);
      return true;
    },
    jobs: {
      create: async (nodeId, kind, params) => {
        // Real UUIDs: the transfer stages are persisted and re-validated via
        // transferStageSchema (jobId is a uuid) — "job-N" would be dropped.
        const job: FakeJobView = { id: randomUUID(), nodeId, kind, status: "running" };
        created.push(job);
        void params;
        return job as never;
      },
      cancel: async (jobId: string) => {
        canceled.push(jobId);
        return true;
      },
      findModel: async (name) => catalog.get(name) ?? null,
      presentNodesFor: async (name) => [...(holders.get(name) ?? [])],
    },
    supportsScriptArgs: (nodeId) => scriptArgs.has(nodeId),
    supportsProvenance: (nodeId) => provenance.has(nodeId),
    encryptionKey: TEST_ENCRYPTION_KEY,
    getStoreView: async (nodeId) => storeViews.get(nodeId) ?? null,
    getSyncModelctlVersion: async () => pin.value,
    getTopology: fakeTopology,
    isPushBeingRepaired: (jobId) => repairing.has(jobId),
    log: () => {},
  };
  return { service: createSetupsService(deps), sent, refreshed, online, created, holders, catalog, storeViews, pin, fabric, repairing, canceled, scriptArgs, provenance, deps };
}

interface Ids {
  head: string;
  nas: string;
  worker: string;
}

d("setups service", () => {
  let h: DbHandle;
  let rings: Rings;
  let sse: SseHub;
  let ctx: Harness;
  let ids: Ids;
  // Nodes a single test adds to the shared fixture set (the harness only
  // surfaces owned rows).
  const extraOwned: string[] = [];

  async function waitFor(pred: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
    const deadline = Date.now() + ms;
    for (;;) {
      if (await pred()) return;
      if (Date.now() > deadline) throw new Error("condition not met in time");
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  beforeAll(async () => {
    h = createDbHandle(url!);
    await h.migrate();
    rings = createRings();
    sse = createSseHub({ heartbeatMs: 0 });
    const store = createNodeStore(h.db, "a".repeat(64));
    const created: Record<string, string> = {};
    for (const [name, kind, role, host] of [
      ["dgx1", "spark", "head", "dgx1.lan"],
      ["nas", "nas", "standalone", "nas.lan"],
      ["spark2", "spark", "worker", "spark2.lan"],
    ] as const) {
      const suffix = `${name}-${Math.random().toString(36).slice(2, 8)}`;
      const { id } = await store.create({ name: suffix, kind: kind as never, role: role as never, host });
      created[name] = id;
    }
    await h.db.update(nodes).set({ nasRoot: "/mnt/nas" }).where(eq(nodes.id, created.nas!));
    ids = { head: created.dgx1!, nas: created.nas!, worker: created.spark2! };
    ctx = makeHarness(h.db, rings, sse, store, () => [...Object.values(created), ...extraOwned]);
    ctx.online.add(ids.head);
  });

  afterAll(async () => {
    await h.close();
  });

  it("creates a setup, assigns the probe port to the head, and refreshes its config", async () => {
    const setup = await ctx.service.create({
      name: "GLM-5.3-Flash-EXL3",
      kind: "cluster",
      model: "GLM-5.3-Flash-EXL3",
      port: 8081,
      headNodeId: ids.head,
      nodes: [{ nodeId: ids.worker, role: "worker" }],
      scriptStart: "/home/me/glm/start.sh",
      scriptStop: "/home/me/glm/stop.sh",
      env: { modelName: true, port: true, extraArgs: "--thinking", modelPath: true, custom: {} },
    });
    expect(setup.status).toBe("stopped");
    expect(setup.startupTimeoutMs).toBe(15 * 60_000);
    const [row] = await h.sql<{ llm_ports: Array<{ port: number }> }[]>`select llm_ports from nodes where id = ${ids.head}`;
    expect(row!.llm_ports.map((p) => p.port)).toContain(8081);
    expect(ctx.refreshed).toContain(ids.head);
  });

  it("rejects duplicate, NAS, unknown, and self workers at create and patch", async () => {
    const base = {
      name: "validated",
      kind: "cluster" as const,
      model: "m-v",
      port: 9003,
      headNodeId: ids.head,
      scriptStart: "/s/start.sh",
      scriptStop: "/s/stop.sh",
      env: { modelName: false, port: false, extraArgs: "", modelPath: false, custom: {} },
    };
    await expect(
      ctx.service.create({ ...base, nodes: [{ nodeId: ids.worker, role: "worker" }, { nodeId: ids.worker, role: "worker" }] }),
    ).rejects.toBeInstanceOf(SetupInvalidError);
    await expect(
      ctx.service.create({ ...base, nodes: [{ nodeId: ids.nas, role: "worker" }] }),
    ).rejects.toThrow("NAS node");
    await expect(
      ctx.service.create({ ...base, nodes: [{ nodeId: randomUUID(), role: "worker" }] }),
    ).rejects.toThrow("unknown worker node");

    const setup = await ctx.service.create({ ...base, nodes: [] });
    await expect(ctx.service.patch(setup.id, { nodes: [{ nodeId: ids.nas, role: "worker" }] })).rejects.toThrow("NAS node");
    await expect(
      ctx.service.patch(setup.id, { nodes: [{ nodeId: ids.worker, role: "worker" }, { nodeId: ids.worker, role: "worker" }] }),
    ).rejects.toBeInstanceOf(SetupInvalidError);
    // The valid patch still lands.
    await ctx.service.patch(setup.id, { nodes: [{ nodeId: ids.worker, role: "worker" }] });
    expect((await ctx.service.get(setup.id))!.nodes).toEqual([{ nodeId: ids.worker, role: "worker" }]);
  });

  it("refuses a MODEL_PATH start when the model is not staged on the head", async () => {
    const setup = await ctx.service.create({
      name: "un-staged",
      kind: "single",
      model: "Only-On-NAS",
      port: 9004,
      headNodeId: ids.head,
      nodes: [],
      scriptStart: "/s/start.sh",
      scriptStop: "/s/stop.sh",
      env: { modelName: false, port: false, extraArgs: "", modelPath: true, custom: {} },
    });
    ctx.holders.set("Only-On-NAS", new Set([ids.nas]));
    await expect(ctx.service.start(setup.id)).rejects.toBeInstanceOf(SetupStartError);
    await expect(ctx.service.start(setup.id)).rejects.toThrow("not staged on");
    // The refusal happens before any frame is sent — no run row, no spawn.
    expect(ctx.sent.some((s) => (s.msg as { setupId?: string }).setupId === setup.id && (s.msg as { type?: string }).type === "setup-start")).toBe(false);
    expect((await ctx.service.get(setup.id))!.status).toBe("stopped");
  });

  it("does not re-announce an unchanged driver state", async () => {
    const setup = await ctx.service.create({
      name: "dedupe",
      kind: "single",
      model: "m-dedupe",
      port: 9005,
      headNodeId: ids.head,
      nodes: [],
      scriptStart: "/s/start.sh",
      scriptStop: "/s/stop.sh",
      env: { modelName: false, port: false, extraArgs: "", modelPath: false, custom: {} },
    });
    const sendSpy = vi.spyOn(sse, "send");
    const evt = { type: "setup-event" as const, setupId: setup.id, runId: null, state: "stopped" as const, exitCode: null, pid: null, pgid: null, error: "MODEL_PATH resolution failed" };
    await ctx.service.onDriverEvent(evt, ids.head);
    const stateFrames = () => sendSpy.mock.calls.filter((c) => (c[0] as { type?: string }).type === "setup-state");
    expect(stateFrames().length).toBe(1);
    // Identical poll reply (the 15 s driver-truth cycle) — no second event.
    await ctx.service.onDriverEvent(evt, ids.head);
    expect(stateFrames().length).toBe(1);
    sendSpy.mockRestore();
  });

  it("validates scripts through the head agent", async () => {
    const promise = ctx.service.validateScripts(ids.head, ["/a/start.sh", "/a/stop.sh"]);
    await waitFor(() => ctx.sent.some((s) => (s.msg as { type?: string }).type === "setup-validate"));
    // Simulate the agent's validate-result frame.
    const sentValidate = ctx.sent.filter((s) => (s.msg as { type?: string }).type === "setup-validate").pop()!;
    expect(sentValidate).toBeDefined();
    ctx.service.onValidateResult(
      {
        type: "setup-validate-result",
        validateId: (sentValidate!.msg as { validateId: string }).validateId,
        results: [
          { script: "/a/start.sh", ok: true, error: null },
          { script: "/a/stop.sh", ok: false, error: "not found" },
        ],
      },
      ids.head,
    );
    const results = await promise;
    expect(results[0]!.ok).toBe(true);
    expect(results[1]!.ok).toBe(false);
  });

  it("refuses to start when the head agent is offline and surfaces nack errors", async () => {
    const setup = await ctx.service.create({
      name: "offline",
      kind: "single",
      model: "m2",
      port: 9001,
      headNodeId: ids.head,
      nodes: [],
      scriptStart: "/s/start.sh",
      scriptStop: "/s/stop.sh",
      env: { modelName: false, port: false, extraArgs: "", modelPath: false, custom: {} },
    });
    ctx.online.delete(ids.head);
    await expect(ctx.service.start(setup.id)).rejects.toBeInstanceOf(SetupOfflineError);
    ctx.online.add(ids.head);

    const failing = ctx.service.start(setup.id);
    await waitFor(() => ctx.sent.some((s) => (s.msg as { type?: string }).type === "setup-start" && (s.msg as { setupId?: string }).setupId === setup.id));
    ctx.service.onDriverAck({ type: "setup-ack", setupId: setup.id, ok: false, error: "start script is not executable" }, ids.head);
    await expect(failing).rejects.toThrow("start script is not executable");
    const after = await ctx.service.get(setup.id);
    expect(after!.status).toBe("failed");
    expect(after!.lastError).toContain("not executable");
  });

  it("stores start/stop arguments and sends them only to an agent that passes them on (IRI-184)", async () => {
    const service = "/home/me/recipes/pico/engine/server/service.sh";
    const base = {
      kind: "single" as const,
      model: "m-args",
      headNodeId: ids.head,
      nodes: [],
      scriptStart: service,
      scriptStop: service,
      env: { modelName: false, port: false, extraArgs: "", modelPath: false, custom: {} },
    };
    const setup = await ctx.service.create({ ...base, name: "args", port: 9031, scriptStartArgs: ["start", "two words"], scriptStopArgs: ["stop"] });
    expect(setup.scriptStartArgs).toEqual(["start", "two words"]);
    expect(setup.scriptStopArgs).toEqual(["stop"]);
    expect((await ctx.service.get(setup.id))!.scriptStopArgs).toEqual(["stop"]);

    // The head's agent predates arguments: starting would run the bare script.
    const framesBefore = ctx.sent.filter((s) => (s.msg as { setupId?: string }).setupId === setup.id).length;
    await expect(ctx.service.start(setup.id)).rejects.toBeInstanceOf(SetupStartError);
    await expect(ctx.service.start(setup.id)).rejects.toThrow("predates start/stop command arguments");
    expect(ctx.sent.filter((s) => (s.msg as { setupId?: string }).setupId === setup.id).length).toBe(framesBefore);
    expect((await ctx.service.get(setup.id))!.status).toBe("stopped");

    ctx.scriptArgs.add(ids.head);
    try {
      const starting = ctx.service.start(setup.id);
      await waitFor(() => ctx.sent.some((s) => (s.msg as { type?: string }).type === "setup-start" && (s.msg as { setupId?: string }).setupId === setup.id));
      ctx.service.onDriverAck({ type: "setup-ack", setupId: setup.id, ok: true, error: null }, ids.head);
      await starting;
      const frame = ctx.sent.find((s) => (s.msg as { type?: string }).type === "setup-start" && (s.msg as { setupId?: string }).setupId === setup.id)!;
      expect(frame.msg).toMatchObject({ scriptStart: service, scriptStop: service, scriptStartArgs: ["start", "two words"], scriptStopArgs: ["stop"] });
    } finally {
      ctx.scriptArgs.delete(ids.head);
    }

    // A patch replaces the lists; leaving them out keeps them.
    const patched = await ctx.service.patch(setup.id, { scriptStartArgs: ["start", "--fast"] });
    expect(patched.scriptStartArgs).toEqual(["start", "--fast"]);
    expect(patched.scriptStopArgs).toEqual(["stop"]);

    // A setup without arguments starts on an old agent exactly as before.
    const plain = await ctx.service.create({ ...base, name: "no-args", port: 9032, scriptStartArgs: [], scriptStopArgs: [] });
    const plainStart = ctx.service.start(plain.id);
    await waitFor(() => ctx.sent.some((s) => (s.msg as { type?: string }).type === "setup-start" && (s.msg as { setupId?: string }).setupId === plain.id));
    ctx.service.onDriverAck({ type: "setup-ack", setupId: plain.id, ok: true, error: null }, ids.head);
    await plainStart;
    const plainFrame = ctx.sent.find((s) => (s.msg as { type?: string }).type === "setup-start" && (s.msg as { setupId?: string }).setupId === plain.id)!;
    expect(plainFrame.msg).toMatchObject({ scriptStartArgs: [], scriptStopArgs: [] });

    // A stored list the contract would refuse never starts as a bare script.
    const broken = await ctx.service.create({ ...base, name: "broken-args", port: 9033, scriptStartArgs: ["start"], scriptStopArgs: [] });
    await h.db.update(setups).set({ scriptStartArgs: ["start", 7] }).where(eq(setups.id, broken.id));
    ctx.scriptArgs.add(ids.head);
    try {
      await expect(ctx.service.start(broken.id)).rejects.toThrow("not valid");
    } finally {
      ctx.scriptArgs.delete(ids.head);
    }
  });

  it("custom environment variables reach the script under Irori's own, and survive patches that omit them (IR-370)", async () => {
    const custom = { DS_FEATURE: "on", TRICKY: "a b \"c\" 'd' x=y $HOME; id", EMPTY: "" };
    const base = {
      kind: "single" as const,
      model: "m-env",
      headNodeId: ids.head,
      nodes: [],
      scriptStart: "/r/start.sh",
      scriptStop: "/r/stop.sh",
      scriptStartArgs: [],
      scriptStopArgs: [],
    };
    const framesOf = (id: string) => ctx.sent.filter((s) => s.msg.type === "setup-start" && s.msg.setupId === id);
    const startEnv = async (id: string): Promise<unknown> => {
      const n = framesOf(id).length;
      const starting = ctx.service.start(id);
      starting.catch(() => {});
      await waitFor(() => framesOf(id).length > n);
      ctx.service.onDriverAck({ type: "setup-ack", setupId: id, ok: true, error: null }, ids.head);
      await starting;
      await h.db.update(setups).set({ status: "stopped" }).where(eq(setups.id, id));
      return framesOf(id).at(-1)!.msg.env;
    };
    const flags = { modelName: true, port: true, extraArgs: "--x", modelPath: false };
    const setup = await ctx.service.create({ ...base, name: "env", port: 9041, env: { ...flags, custom } });
    expect(setup.env.custom).toEqual(custom);
    expect(await startEnv(setup.id)).toEqual({ ...custom, MODEL_NAME: "m-env", PORT: "9041", EXTRA_ARGS: "--x" });

    // Usage capture: the agent picks PORT, so the hub still omits it.
    await ctx.service.patch(setup.id, { captureProxy: true });
    expect(await startEnv(setup.id)).toEqual({ ...custom, MODEL_NAME: "m-env", EXTRA_ARGS: "--x" });
    await ctx.service.patch(setup.id, { captureProxy: false });

    // No env, or an env without `custom`, keeps them; `{}` clears them.
    expect((await ctx.service.patch(setup.id, { name: "env2" })).env.custom).toEqual(custom);
    const kept = await ctx.service.patch(setup.id, { env: { ...flags, port: false } });
    expect(kept.env).toEqual({ ...flags, port: false, custom });
    expect((await ctx.service.patch(setup.id, { env: { ...flags, custom: {} } })).env.custom).toEqual({});

    // A row saved before the field existed reads and starts as before.
    await h.db.update(setups).set({ env: flags }).where(eq(setups.id, setup.id));
    expect((await ctx.service.get(setup.id))!.env.custom).toEqual({});
    expect(await startEnv(setup.id)).toEqual({ MODEL_NAME: "m-env", PORT: "9041", EXTRA_ARGS: "--x" });

    // A refused name that got into the row anyway stays readable, never starts.
    await h.db.update(setups).set({ env: { ...flags, custom: { LD_PRELOAD: "/x.so" } } }).where(eq(setups.id, setup.id));
    expect((await ctx.service.get(setup.id))!.env.custom).toEqual({ LD_PRELOAD: "/x.so" });
    const before = framesOf(setup.id).length;
    await expect(ctx.service.start(setup.id)).rejects.toThrow(/LD_PRELOAD/);
    expect(framesOf(setup.id).length).toBe(before);
  });

  describe("engine bearer token (IRI-185)", () => {
    const base = {
      kind: "single" as const,
      model: "m-token",
      nodes: [],
      scriptStart: "/s/start.sh",
      scriptStop: "/s/stop.sh",
      scriptStartArgs: [],
      scriptStopArgs: [],
      env: { modelName: false, port: false, extraArgs: "", modelPath: false, custom: {} },
    };
    const start = async (id: string): Promise<void> => {
      const before = ctx.sent.length;
      const starting = ctx.service.start(id);
      await waitFor(() => ctx.sent.slice(before).some((s) => (s.msg as { type?: string }).type === "setup-start" && (s.msg as { setupId?: string }).setupId === id));
      ctx.service.onDriverAck({ type: "setup-ack", setupId: id, ok: true, error: null }, ids.head);
      await starting;
    };
    const settle = async (id: string): Promise<void> => {
      await ctx.service.onDriverEvent({ type: "setup-event", setupId: id, runId: null, state: "stopped", exitCode: 0, pid: null, pgid: null, error: null }, ids.head);
      await waitFor(async () => (await ctx.service.get(id))!.status === "stopped");
    };
    const keys = (): Promise<Map<number, string>> => ctx.service.engineApiKeys(ids.head);

    it("stores the token encrypted and never returns it", async () => {
      const TOKEN = "sk-pico-Secret_123";
      const setup = await ctx.service.create({ ...base, headNodeId: ids.head, name: "token", port: 9041, apiKey: TOKEN });
      expect(setup.apiKeySet).toBe(true);
      // Nothing the API serves carries the token.
      expect(JSON.stringify(setup)).not.toContain(TOKEN);
      expect(JSON.stringify(await ctx.service.get(setup.id))).not.toContain(TOKEN);
      expect(JSON.stringify(await ctx.service.list())).not.toContain(TOKEN);
      // At rest it is an AES-256-GCM envelope, not the token.
      const [stored] = await h.db.select().from(setups).where(eq(setups.id, setup.id));
      expect(stored!.apiKeyEnc).toMatch(/^v1:/);
      expect(JSON.stringify(stored)).not.toContain(TOKEN);

      // A patch that leaves the token out keeps it; null clears it.
      expect((await ctx.service.patch(setup.id, { name: "token-renamed" })).apiKeySet).toBe(true);
      expect((await ctx.service.patch(setup.id, { apiKey: null })).apiKeySet).toBe(false);
      const [cleared] = await h.db.select().from(setups).where(eq(setups.id, setup.id));
      expect(cleared!.apiKeyEnc).toBeNull();
    });

    it("presents the token only while the setup is starting or running, and tells the head at each change", async () => {
      const setup = await ctx.service.create({ ...base, headNodeId: ids.head, name: "live-token", port: 9043, apiKey: "sk-live" });
      // Saved but stopped: nothing listens for this setup, so no token goes out.
      expect((await keys()).has(9043)).toBe(false);

      let mark = ctx.refreshed.length;
      await start(setup.id);
      expect(ctx.refreshed.slice(mark)).toContain(ids.head);
      expect((await keys()).get(9043)).toBe("sk-live");
      // Another node's config never carries it.
      expect((await ctx.service.engineApiKeys(ids.worker)).size).toBe(0);

      // starting → running changes nothing the agent needs: no frame for it.
      mark = ctx.refreshed.length;
      rings.pushLlm(ids.head, { serverTimeMs: Date.now(), ports: [makeLlmPort({ port: 9043, host: "127.0.0.1", detected: true, model: "m-token" })] });
      await ctx.service.tick();
      expect((await ctx.service.get(setup.id))!.status).toBe("running");
      expect(ctx.refreshed.length).toBe(mark);
      expect((await keys()).get(9043)).toBe("sk-live");

      // Replacing it takes effect on the next config-update, no restart.
      mark = ctx.refreshed.length;
      await ctx.service.patch(setup.id, { apiKey: "sk-rotated" });
      expect(ctx.refreshed.slice(mark)).toContain(ids.head);
      expect((await keys()).get(9043)).toBe("sk-rotated");

      // A rename is not a token change and pushes nothing.
      mark = ctx.refreshed.length;
      await ctx.service.patch(setup.id, { name: "live-token-renamed" });
      expect(ctx.refreshed.length).toBe(mark);

      // Clearing it withdraws it.
      mark = ctx.refreshed.length;
      await ctx.service.patch(setup.id, { apiKey: null });
      expect(ctx.refreshed.slice(mark)).toContain(ids.head);
      expect((await keys()).has(9043)).toBe(false);

      // Stopping withdraws it: the freed port must not be offered the token.
      await ctx.service.patch(setup.id, { apiKey: "sk-again" });
      expect((await keys()).get(9043)).toBe("sk-again");
      // The engine is gone from the port before the driver reports the exit.
      rings.pushLlm(ids.head, { serverTimeMs: Date.now(), ports: [makeLlmPort({ port: 9043, host: "127.0.0.1", detected: false, model: null })] });
      mark = ctx.refreshed.length;
      await settle(setup.id);
      expect(ctx.refreshed.slice(mark)).toContain(ids.head);
      expect((await keys()).has(9043)).toBe(false);
    });

    it("a stopped sibling on the same port never lends its token (review WARN 1-2)", async () => {
      const withToken = await ctx.service.create({ ...base, headNodeId: ids.head, name: "sib-token", port: 9051, apiKey: "sk-sib" });
      const plain = await ctx.service.create({ ...base, headNodeId: ids.head, name: "sib-plain", port: 9051 });
      expect((await keys()).has(9051)).toBe(false);

      // The token-less setup runs: its engine must not be sent the sibling's token,
      // whatever was saved or touched last.
      await start(plain.id);
      await ctx.service.patch(withToken.id, { name: "sib-token-touched" });
      expect((await keys()).has(9051)).toBe(false);
      let mark = ctx.refreshed.length;
      await settle(plain.id);
      // Its stop still tells the head: a token exists on this port.
      expect(ctx.refreshed.slice(mark)).toContain(ids.head);

      // Now the token setup runs and gets its own token; writes to the stopped
      // sibling (a rename, a refused start) change nothing.
      mark = ctx.refreshed.length;
      await start(withToken.id);
      expect(ctx.refreshed.slice(mark)).toContain(ids.head);
      expect((await keys()).get(9051)).toBe("sk-sib");
      await ctx.service.patch(plain.id, { name: "sib-plain-touched" });
      await expect(ctx.service.start(plain.id)).rejects.toBeInstanceOf(SetupStartError);
      expect((await keys()).get(9051)).toBe("sk-sib");
      await settle(withToken.id);
      expect((await keys()).has(9051)).toBe(false);
    });

    it("a setup adopted on poll truth presents its token; stopping never does (second review)", async () => {
      const setup = await ctx.service.create({ ...base, headNodeId: ids.head, name: "adopted", model: "adopted-model", port: 9053, apiKey: "sk-adopt" });
      const pollReply = (): Promise<void> =>
        ctx.service.onDriverEvent({ type: "setup-event", setupId: setup.id, runId: null, state: "stopped", exitCode: null, pid: null, pgid: null, error: null }, ids.head);

      // Nothing answers the port: the driver poll leaves the row stopped.
      await pollReply();
      expect((await ctx.service.get(setup.id))!.status).toBe("stopped");
      expect((await keys()).has(9053)).toBe(false);

      // An engine answers behind its auth wall (started by hand): its model
      // cannot be read, so no setup can claim it yet (IRI-187) — the row stays
      // stopped. IRI-188: the tick lends the stopped setup's token to that
      // port's probe and tells the head.
      rings.pushLlm(ids.head, { serverTimeMs: Date.now(), ports: [makeLlmPort({ port: 9053, host: "127.0.0.1", detected: true, model: null })] });
      await pollReply();
      expect((await ctx.service.get(setup.id))!.status).toBe("stopped");
      let mark = ctx.refreshed.length;
      await ctx.service.tick();
      expect(ctx.refreshed.slice(mark)).toContain(ids.head);
      expect((await keys()).get(9053)).toBe("sk-adopt");
      // The loan stays while the engine answers, even once the model reads
      // (no flapping), until the setup adopts the engine.
      rings.pushLlm(ids.head, { serverTimeMs: Date.now(), ports: [makeLlmPort({ port: 9053, host: "127.0.0.1", detected: true, model: "adopted-model" })] });
      mark = ctx.refreshed.length;
      await ctx.service.tick();
      expect(ctx.refreshed.length).toBe(mark);
      expect((await keys()).get(9053)).toBe("sk-adopt");
      // With the model readable the poll adopts it; the token is now its own.
      await pollReply();
      expect((await ctx.service.get(setup.id))!.status).toBe("running");
      expect((await ctx.service.get(setup.id))!.health).toBe("healthy");
      await ctx.service.tick();
      expect((await keys()).get(9053)).toBe("sk-adopt");

      // Stop: from the moment the row is `stopping`, no token is presented.
      mark = ctx.refreshed.length;
      const stopping = ctx.service.stop(setup.id);
      await waitFor(async () => (await ctx.service.get(setup.id))!.status === "stopping");
      expect((await keys()).has(9053)).toBe(false);
      expect(ctx.refreshed.slice(mark)).toContain(ids.head);
      ctx.service.onDriverAck({ type: "setup-ack", setupId: setup.id, ok: true, error: null }, ids.head);
      await stopping;
      expect((await ctx.service.get(setup.id))!.status).toBe("stopped");
      expect((await keys()).has(9053)).toBe(false);

      // Inside the stop grace a stale "still answering" snapshot does not re-adopt it.
      await pollReply();
      expect((await ctx.service.get(setup.id))!.status).toBe("stopped");
      expect((await keys()).has(9053)).toBe(false);

      // Stop on the already-stopped row passes through `stopping` again:
      // still no token, not even briefly.
      const again = ctx.service.stop(setup.id);
      await waitFor(async () => (await ctx.service.get(setup.id))!.status === "stopping");
      expect((await keys()).has(9053)).toBe(false);
      ctx.service.onDriverAck({ type: "setup-ack", setupId: setup.id, ok: true, error: null }, ids.head);
      await again;
    });

    it("lends a stopped setup's token only to an unreadable engine on its own port (IRI-188)", async () => {
      const lender = await ctx.service.create({ ...base, headNodeId: ids.head, name: "lender", model: "lender-model", port: 9057, apiKey: "sk-lend" });
      const plain = await ctx.service.create({ ...base, headNodeId: ids.head, name: "lend-plain", model: "plain-model", port: 9057 });
      // Nothing answers: no loan.
      rings.pushLlm(ids.head, { serverTimeMs: Date.now(), ports: [makeLlmPort({ port: 9057, host: "127.0.0.1", detected: false, model: null })] });
      await ctx.service.tick();
      expect((await keys()).has(9057)).toBe(false);
      // An engine whose model reads without any token: no loan either.
      rings.pushLlm(ids.head, { serverTimeMs: Date.now(), ports: [makeLlmPort({ port: 9057, host: "127.0.0.1", detected: true, model: "open-engine" })] });
      await ctx.service.tick();
      expect((await keys()).has(9057)).toBe(false);
      // The token-less setup runs healthy: its engine is never sent the token.
      rings.pushLlm(ids.head, { serverTimeMs: Date.now(), ports: [makeLlmPort({ port: 9057, host: "127.0.0.1", detected: false, model: null })] });
      await start(plain.id);
      rings.pushLlm(ids.head, { serverTimeMs: Date.now(), ports: [makeLlmPort({ port: 9057, host: "127.0.0.1", detected: true, model: "plain-model" })] });
      await ctx.service.tick();
      expect((await ctx.service.get(plain.id))!.health).toBe("healthy");
      rings.pushLlm(ids.head, { serverTimeMs: Date.now(), ports: [makeLlmPort({ port: 9057, host: "127.0.0.1", detected: true, model: null })] });
      expect((await keys()).has(9057)).toBe(false);
      await settle(plain.id);
      // Right after a stop the engine answering is the one being stopped: no loan.
      await ctx.service.tick();
      expect((await keys()).has(9057)).toBe(false);
      // Past the stop grace an unreadable engine answers and no live setup
      // presents a token: lent.
      const realNow = Date.now;
      const later = realNow() + 31_000;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => later);
      try {
        rings.pushLlm(ids.head, { serverTimeMs: later, ports: [makeLlmPort({ port: 9057, host: "127.0.0.1", detected: true, model: null })] });
        await ctx.service.tick();
        expect((await keys()).get(9057)).toBe("sk-lend");
        // Another port is never offered it.
        expect([...(await keys()).keys()]).toEqual([9057]);
        // The model then reads as one the lender does not declare: the loan ends.
        rings.pushLlm(ids.head, { serverTimeMs: later, ports: [makeLlmPort({ port: 9057, host: "127.0.0.1", detected: true, model: "someone-else-7b" })] });
        await ctx.service.tick();
        expect((await keys()).has(9057)).toBe(false);
        // Without the token it reads unreadable again — but this engine was
        // shown not to be the lender's: no new loan, tick after tick.
        rings.pushLlm(ids.head, { serverTimeMs: later, ports: [makeLlmPort({ port: 9057, host: "127.0.0.1", detected: true, model: null })] });
        await ctx.service.tick();
        await ctx.service.tick();
        expect((await keys()).has(9057)).toBe(false);
        // Once that engine goes away, the next unreadable engine may be lent to.
        rings.pushLlm(ids.head, { serverTimeMs: later, ports: [makeLlmPort({ port: 9057, host: "127.0.0.1", detected: false, model: null })] });
        await ctx.service.tick();
        rings.pushLlm(ids.head, { serverTimeMs: later, ports: [makeLlmPort({ port: 9057, host: "127.0.0.1", detected: true, model: null })] });
        await ctx.service.tick();
        expect((await keys()).get(9057)).toBe("sk-lend");
      } finally {
        clock.mockRestore();
      }
      // The engine goes away: the loan is withdrawn and the head told.
      rings.pushLlm(ids.head, { serverTimeMs: Date.now(), ports: [makeLlmPort({ port: 9057, host: "127.0.0.1", detected: false, model: null })] });
      const mark = ctx.refreshed.length;
      await ctx.service.tick();
      expect(ctx.refreshed.slice(mark)).toContain(ids.head);
      expect((await keys()).has(9057)).toBe(false);
      await h.db.delete(setups).where(inArray(setups.id, [lender.id, plain.id]));
    });

    it("a live setup's token follows it to a new port", async () => {
      const setup = await ctx.service.create({ ...base, headNodeId: ids.head, name: "mover", port: 9055, apiKey: "sk-move" });
      await start(setup.id);
      await ctx.service.patch(setup.id, { port: 9056 });
      const moved = await keys();
      expect(moved.get(9056)).toBe("sk-move");
      expect(moved.has(9055)).toBe(false);
      await settle(setup.id);
    });

    it("a token that cannot be decrypted is skipped, and none is stored without the hub key", async () => {
      const setup = await ctx.service.create({ ...base, headNodeId: ids.head, name: "broken-token", port: 9061, apiKey: "sk-good" });
      await start(setup.id);
      expect((await keys()).get(9061)).toBe("sk-good");
      await h.db.update(setups).set({ apiKeyEnc: "v1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" }).where(eq(setups.id, setup.id));
      expect((await keys()).has(9061)).toBe(false);
      // The setup still reads; it reports a token as stored.
      expect((await ctx.service.get(setup.id))!.apiKeySet).toBe(true);

      const noKey = createSetupsService({ ...ctx.deps, encryptionKey: null });
      await expect(noKey.create({ ...base, headNodeId: ids.head, name: "no-hub-key", port: 9062, apiKey: "sk-x" })).rejects.toBeInstanceOf(SetupInvalidError);
      await expect(noKey.patch(setup.id, { apiKey: "sk-y" })).rejects.toThrow("ENCRYPTION_KEY");
      expect((await noKey.engineApiKeys(ids.head)).size).toBe(0);
      // Clearing needs no key.
      expect((await noKey.patch(setup.id, { apiKey: null })).apiKeySet).toBe(false);
      await settle(setup.id);
    });
  });

  it("starts with env exports and modelPathName, then derives health from the probe", async () => {
    const setup = await ctx.service.create({
      name: "health",
      kind: "single",
      model: "GLM-5.3-Flash-EXL3",
      port: 8081,
      headNodeId: ids.head,
      nodes: [],
      scriptStart: "/home/me/glm/start.sh",
      scriptStop: "/home/me/glm/stop.sh",
      env: { modelName: true, port: true, extraArgs: "--thinking", modelPath: true, custom: {} },
    });
    // MODEL_PATH starts pre-flight against the local-store inventory (IR-82):
    // the head must hold the model or the start refuses before spawning.
    ctx.holders.set("GLM-5.3-Flash-EXL3", new Set([ids.head]));
    const starting = ctx.service.start(setup.id);
    await waitFor(() => ctx.sent.some((s) => (s.msg as { type?: string }).type === "setup-start" && (s.msg as { setupId?: string }).setupId === setup.id));
    ctx.service.onDriverAck({ type: "setup-ack", setupId: setup.id, ok: true, error: null }, ids.head);
    const info = await starting;
    expect(info.status).toBe("starting");

    // The agent gets MODEL_NAME/PORT/EXTRA_ARGS exports and the resolve flag.
    const frames = ctx.sent.filter((s) => s.nodeId === ids.head && (s.msg as { type?: string }).type === "setup-start");
    const frame = frames[frames.length - 1]!;
    expect(frame).toBeDefined();
    const env = (frame!.msg as { env: Record<string, string> }).env;
    expect(env).toMatchObject({ MODEL_NAME: "GLM-5.3-Flash-EXL3", PORT: "8081", EXTRA_ARGS: "--thinking" });
    expect((frame!.msg as { modelPathName: string | null }).modelPathName).toBe("GLM-5.3-Flash-EXL3");

    // Driver running → status starting until the probe confirms.
    await ctx.service.onDriverEvent({ type: "setup-event", setupId: setup.id, runId: null, state: "running", exitCode: null, pid: 10, pgid: 10, error: null }, ids.head);
    expect((await ctx.service.get(setup.id))!.status).toBe("starting");

    rings.pushLlm(ids.head, {
      serverTimeMs: Date.now(),
      ports: [makeLlmPort({ port: 8081, host: "127.0.0.1", detected: true, model: "glm-5.3-flash-exl3" })],
    });
    await ctx.service.tick();
    const healthy = await ctx.service.get(setup.id);
    expect(healthy!.status).toBe("running");
    expect(healthy!.health).toBe("healthy");

    // A different engine on the port → foreign (nothing was stopped).
    rings.pushLlm(ids.head, {
      serverTimeMs: Date.now(),
      ports: [makeLlmPort({ port: 8081, host: "127.0.0.1", detected: true, model: "qwen3-8b" })],
    });
    await ctx.service.tick();
    expect((await ctx.service.get(setup.id))!.health).toBe("foreign");

    // Startup timeout never overrides an answered probe: the port answers a
    // DIFFERENT engine, so foreign is the truthful state (health axis).
    await h.db.execute(sql`update setups set last_started_at = now() - interval '16 minutes' where id = ${setup.id}`);
    await ctx.service.tick();
    expect((await ctx.service.get(setup.id))!.health).toBe("foreign");

    // A silent probe on a HEALTHY setup demotes it (engine crash / kill).
    rings.pushLlm(ids.head, {
      serverTimeMs: Date.now(),
      ports: [makeLlmPort({ port: 8081, host: "127.0.0.1", detected: true, model: "glm-5.3-flash-exl3" })],
    });
    await ctx.service.tick();
    expect((await ctx.service.get(setup.id))!.health).toBe("healthy");
    rings.pushLlm(ids.head, {
      serverTimeMs: Date.now(),
      ports: [makeLlmPort({ port: 8081, host: "127.0.0.1", detected: false, model: null })],
    });
    await ctx.service.tick();
    const demoted = await ctx.service.get(setup.id);
    expect(demoted!.health).toBe("timeout");
    expect(demoted!.lastError).toContain("stopped answering");

    // With nothing having ever answered and the budget elapsed, timeout too.
    await h.db.execute(sql`update setups set health = null, last_started_at = now() - interval '16 minutes' where id = ${setup.id}`);
    await ctx.service.tick();
    expect((await ctx.service.get(setup.id))!.health).toBe("timeout");

    // A poll-reported stop (exitCode null) demotes when the probe sees
    // nothing on the port (the ring's latest pass here is detected:false).
    // The opposite case — a daemonized engine still answering — is covered
    // by the IR-151 probe-truth tests below.
    const stopping = ctx.service.stop(setup.id);
    await waitFor(() => ctx.sent.some((s) => (s.msg as { type?: string }).type === "setup-stop" && (s.msg as { setupId?: string }).setupId === setup.id));
    ctx.service.onDriverAck({ type: "setup-ack", setupId: setup.id, ok: true, error: null }, ids.head);
    expect((await stopping)!.status).toBe("stopped");
    await ctx.service.onDriverEvent({ type: "setup-event", setupId: setup.id, runId: null, state: "stopped", exitCode: null, pid: null, pgid: null, error: null }, ids.head);
    const afterPoll = await ctx.service.get(setup.id);
    expect(afterPoll!.status).toBe("stopped");
    expect(afterPoll!.health).toBeNull();
  });

  it("keeps a daemonized engine running on poll truth when the probe answers (IR-151)", async () => {
    const setup = await ctx.service.create({
      name: "daemonized",
      kind: "single",
      model: "Daemonized-Model",
      port: 9151,
      headNodeId: ids.head,
      nodes: [],
      scriptStart: "/s/start.sh",
      scriptStop: "/s/stop.sh",
      env: { modelName: false, port: false, extraArgs: "", modelPath: false, custom: {} },
    });
    // Start, ack, driver running → starting.
    const starting = ctx.service.start(setup.id);
    await waitFor(() => ctx.sent.some((s) => (s.msg as { type?: string }).type === "setup-start" && (s.msg as { setupId?: string }).setupId === setup.id));
    ctx.service.onDriverAck({ type: "setup-ack", setupId: setup.id, ok: true, error: null }, ids.head);
    await starting;
    // The recipe daemonizes: the start script's own exit 0 with the engine
    // answering the declared model promotes via the probe (pre-existing rule).
    rings.pushLlm(ids.head, {
      serverTimeMs: Date.now(),
      ports: [makeLlmPort({ port: 9151, host: "127.0.0.1", detected: true, model: "daemonized-model" })],
    });
    await ctx.service.onDriverEvent({ type: "setup-event", setupId: setup.id, runId: null, state: "stopped", exitCode: 0, pid: 10, pgid: 10, error: null }, ids.head);
    expect((await ctx.service.get(setup.id))!.status).toBe("running");

    // The 15 s driver-truth poll reports stopped (exitCode null, engine lives
    // outside the recorded group). Pre-IR-151 this demoted to stopped/null;
    // probe truth now keeps the row running/healthy.
    await ctx.service.onDriverEvent({ type: "setup-event", setupId: setup.id, runId: null, state: "stopped", exitCode: null, pid: null, pgid: null, error: null }, ids.head);
    const held = await ctx.service.get(setup.id);
    expect(held!.status).toBe("running");
    expect(held!.health).toBe("healthy");

    // IRI-187: the process is gone and a DIFFERENT engine answers the port —
    // that engine is someone else's, so the row is stopped (never "running" on
    // a foreign engine) and says what answers instead.
    rings.pushLlm(ids.head, {
      serverTimeMs: Date.now(),
      ports: [makeLlmPort({ port: 9151, host: "127.0.0.1", detected: true, model: "someone-else-7b" })],
    });
    await ctx.service.onDriverEvent({ type: "setup-event", setupId: setup.id, runId: null, state: "stopped", exitCode: null, pid: null, pgid: null, error: null }, ids.head);
    const displaced = await ctx.service.get(setup.id);
    expect(displaced!.status).toBe("stopped");
    expect(displaced!.health).toBeNull();
    expect(displaced!.lastError).toContain("answers someone-else-7b");

    // Nothing answering → the poll demotes (engine really gone).
    rings.pushLlm(ids.head, {
      serverTimeMs: Date.now(),
      ports: [makeLlmPort({ port: 9151, host: "127.0.0.1", detected: false, model: null })],
    });
    await ctx.service.onDriverEvent({ type: "setup-event", setupId: setup.id, runId: null, state: "stopped", exitCode: null, pid: null, pgid: null, error: null }, ids.head);
    const down = await ctx.service.get(setup.id);
    expect(down!.status).toBe("stopped");
    expect(down!.health).toBeNull();
    const cleanup = ctx.service.stop(setup.id);
    await waitFor(() => ctx.sent.some((s) => (s.msg as { type?: string }).type === "setup-stop" && (s.msg as { setupId?: string }).setupId === setup.id));
    ctx.service.onDriverAck({ type: "setup-ack", setupId: setup.id, ok: true, error: null }, ids.head);
    await cleanup;
  });

  it("a settled stop is not undone by a pre-kill probe snapshot (IR-151 grace)", async () => {
    const setup = await ctx.service.create({
      name: "stop-grace",
      kind: "single",
      model: "Grace-Model",
      port: 9152,
      headNodeId: ids.head,
      nodes: [],
      scriptStart: "/s/start.sh",
      scriptStop: "/s/stop.sh",
      env: { modelName: false, port: false, extraArgs: "", modelPath: false, custom: {} },
    });
    const starting = ctx.service.start(setup.id);
    await waitFor(() => ctx.sent.some((s) => (s.msg as { type?: string }).type === "setup-start" && (s.msg as { setupId?: string }).setupId === setup.id));
    ctx.service.onDriverAck({ type: "setup-ack", setupId: setup.id, ok: true, error: null }, ids.head);
    await starting;
    rings.pushLlm(ids.head, {
      serverTimeMs: Date.now(),
      ports: [makeLlmPort({ port: 9152, host: "127.0.0.1", detected: true, model: "grace-model" })],
    });
    await ctx.service.tick();
    expect((await ctx.service.get(setup.id))!.health).toBe("healthy");

    // Stop settles while the node's probe still holds the pre-kill snapshot.
    const stopping = ctx.service.stop(setup.id);
    await waitFor(() => ctx.sent.filter((s) => (s.msg as { type?: string }).type === "setup-stop" && (s.msg as { setupId?: string }).setupId === setup.id).length > 0);
    ctx.service.onDriverAck({ type: "setup-ack", setupId: setup.id, ok: true, error: null }, ids.head);
    expect((await stopping)!.status).toBe("stopped");
    // A driver-truth poll arriving now must NOT promote off the stale snapshot.
    await ctx.service.onDriverEvent({ type: "setup-event", setupId: setup.id, runId: null, state: "stopped", exitCode: null, pid: null, pgid: null, error: null }, ids.head);
    const after = await ctx.service.get(setup.id);
    expect(after!.status).toBe("stopped");
    expect(after!.health).toBeNull();
  });

  it("forwards stop for a falsely-stopped row — no silent no-op (IR-151)", async () => {
    const setup = await ctx.service.create({
      name: "escape",
      kind: "single",
      model: "Escape-Model",
      port: 9153,
      headNodeId: ids.head,
      nodes: [],
      scriptStart: "/s/start.sh",
      scriptStop: "/s/stop.sh",
      env: { modelName: false, port: false, extraArgs: "", modelPath: false, custom: {} },
    });
    // Row never started (status stopped) — stop() used to early-return.
    const before = ctx.sent.length;
    const stopping = ctx.service.stop(setup.id);
    await waitFor(() => ctx.sent.some((s) => (s.msg as { type?: string }).type === "setup-stop" && (s.msg as { setupId?: string }).setupId === setup.id));
    expect(ctx.sent.length).toBeGreaterThan(before); // the frame really went out
    // Agent has no driver record → the harmless nack settles clean.
    ctx.service.onDriverAck({ type: "setup-ack", setupId: setup.id, ok: false, error: "setup is not running" }, ids.head);
    const done = await stopping;
    expect(done!.status).toBe("stopped");
    expect(done!.lastError).toBeNull();
    // Review fix: a stopped row on an offline head has nothing to forward (the
    // probe that would flag a ghost engine comes from that same agent) — it
    // returns unchanged instead of a 409.
    ctx.online.delete(ids.head);
    const offline = await ctx.service.stop(setup.id);
    expect(offline!.status).toBe("stopped");
    ctx.online.add(ids.head);
  });

  it("saves any number of setups on one head port; only start refuses a busy port (IRI-186)", async () => {
    const base = {
      kind: "single" as const,
      headNodeId: ids.head,
      nodes: [],
      scriptStart: "/s/start.sh",
      scriptStop: "/s/stop.sh",
      env: { modelName: false, port: false, extraArgs: "", modelPath: false, custom: {} },
    };
    const holder = await ctx.service.create({ ...base, name: "clash-holder", model: "Clash-Holder", port: 9160 });
    const starting = ctx.service.start(holder.id);
    await waitFor(() => ctx.sent.some((s) => (s.msg as { type?: string }).type === "setup-start" && (s.msg as { setupId?: string }).setupId === holder.id));
    ctx.service.onDriverAck({ type: "setup-ack", setupId: holder.id, ok: true, error: null }, ids.head);
    await starting;

    // Alternative configs for the same port are saved while the holder runs:
    // a create, and a patch that moves another setup onto the port.
    const dup = await ctx.service.create({ ...base, name: "clash-dup", model: "Clash-Dup", port: 9160 });
    expect(dup.port).toBe(9160);
    const parked = await ctx.service.create({ ...base, name: "clash-parked", model: "Clash-Parked", port: 9170 });
    expect((await ctx.service.patch(parked.id, { port: 9160 })).port).toBe(9160);

    // Two engines cannot bind one port (IR-155): starting either of them is
    // refused, and the error names the holder so the owner can act.
    await expect(ctx.service.start(dup.id)).rejects.toThrowError(/in use by setup "clash-holder"/);
    await expect(ctx.service.start(parked.id)).rejects.toThrowError(SetupStartError);
    expect(ctx.sent.some((s) => (s.msg as { type?: string }).type === "setup-start" && (s.msg as { setupId?: string }).setupId === dup.id)).toBe(false);

    // Once the holder is stopped the port is free again.
    const stopping = ctx.service.stop(holder.id);
    await waitFor(() => ctx.sent.some((s) => (s.msg as { type?: string }).type === "setup-stop" && (s.msg as { setupId?: string }).setupId === holder.id));
    ctx.service.onDriverAck({ type: "setup-ack", setupId: holder.id, ok: true, error: null }, ids.head);
    await stopping;
    await h.db.delete(setups).where(inArray(setups.id, [holder.id, dup.id, parked.id]));
  });

  it("credits a hand-started engine to the setup that declares its model, not the last one started (IRI-187)", async () => {
    const base = {
      kind: "single" as const,
      headNodeId: ids.head,
      nodes: [],
      scriptStart: "/s/start.sh",
      scriptStop: "/s/stop.sh",
      env: { modelName: false, port: false, extraArgs: "", modelPath: false, custom: {} },
    };
    // GLM ran here before; DeepSeek is saved on the same port and never started.
    const glm = await ctx.service.create({ ...base, name: "GLM-5.3-Flash-EXL3-TP4", model: "GLM-5.3-Flash-EXL3", port: 9180 });
    const ds = await ctx.service.create({ ...base, name: "DeepSeek-4.1-Flash-1017", model: "DeepSeek-V4.1-Flash-1017", port: 9180 });
    const starting = ctx.service.start(glm.id);
    await waitFor(() => ctx.sent.some((s) => (s.msg as { type?: string }).type === "setup-start" && (s.msg as { setupId?: string }).setupId === glm.id));
    ctx.service.onDriverAck({ type: "setup-ack", setupId: glm.id, ok: true, error: null }, ids.head);
    await starting;
    rings.pushLlm(ids.head, { serverTimeMs: Date.now(), ports: [makeLlmPort({ port: 9180, host: "127.0.0.1", detected: true, model: "glm-5.3-flash-exl3" })] });
    await ctx.service.tick();
    expect((await ctx.service.get(glm.id))!.health).toBe("healthy");

    // The operator kills GLM by hand and starts DeepSeek by hand on the port.
    rings.pushLlm(ids.head, { serverTimeMs: Date.now(), ports: [makeLlmPort({ port: 9180, host: "127.0.0.1", detected: true, model: "deepseek-v4.1-flash-1017" })] });
    // The engine is DeepSeek's (the setup that declares its model). While
    // GLM's driver may still be live, the health watcher only flags the wrong
    // engine and says who serves the port — it never stops a row itself.
    await ctx.service.tick();
    const glmFlagged = await ctx.service.get(glm.id);
    expect(glmFlagged!.health).toBe("foreign");
    expect(glmFlagged!.lastError).toContain("DeepSeek-4.1-Flash-1017");
    // The driver-truth poll: GLM's process is gone → GLM is stopped.
    const poll = (id: string) =>
      ctx.service.onDriverEvent({ type: "setup-event", setupId: id, runId: null, state: "stopped", exitCode: null, pid: null, pgid: null, error: null }, ids.head);
    await poll(glm.id);
    const glmAfter = await ctx.service.get(glm.id);
    expect(glmAfter!.status).toBe("stopped");
    expect(glmAfter!.health).toBeNull();
    expect(glmAfter!.lastError).toContain("deepseek-v4.1-flash-1017");
    // DeepSeek never started through Irori, yet the engine is its model: adopted.
    await poll(ds.id);
    const dsAfter = await ctx.service.get(ds.id);
    expect(dsAfter!.status).toBe("running");
    expect(dsAfter!.health).toBe("healthy");
    // Further polls and ticks keep it that way; GLM is not resurrected.
    await poll(glm.id);
    await ctx.service.tick();
    expect((await ctx.service.get(glm.id))!.status).toBe("stopped");
    expect((await ctx.service.get(ds.id))!.health).toBe("healthy");

    // An engine whose model no setup declares belongs to nobody.
    rings.pushLlm(ids.head, { serverTimeMs: Date.now(), ports: [makeLlmPort({ port: 9180, host: "127.0.0.1", detected: true, model: "qwen3-8b" })] });
    await poll(ds.id);
    expect((await ctx.service.get(ds.id))!.status).toBe("stopped");
    await poll(glm.id);
    expect((await ctx.service.get(glm.id))!.status).toBe("stopped");
    await h.db.delete(setups).where(inArray(setups.id, [glm.id, ds.id]));
  });

  it("a setup whose process is gone does not keep an engine its parked sibling declares exactly (review N1)", async () => {
    const base = {
      kind: "single" as const,
      headNodeId: ids.head,
      nodes: [],
      scriptStart: "/s/start.sh",
      scriptStop: "/s/stop.sh",
      env: { modelName: false, port: false, extraArgs: "", modelPath: false, custom: {} },
    };
    const loose = await ctx.service.create({ ...base, name: "qwen-loose", model: "Qwen3", port: 9188 });
    const exact = await ctx.service.create({ ...base, name: "qwen-exact", model: "Qwen3-32B", port: 9188 });
    const starting = ctx.service.start(loose.id);
    await waitFor(() => ctx.sent.some((s) => (s.msg as { type?: string }).type === "setup-start" && (s.msg as { setupId?: string }).setupId === loose.id));
    ctx.service.onDriverAck({ type: "setup-ack", setupId: loose.id, ok: true, error: null }, ids.head);
    await starting;
    // Killed by hand; qwen3-32b started by hand on the port.
    rings.pushLlm(ids.head, { serverTimeMs: Date.now(), ports: [makeLlmPort({ port: 9188, host: "127.0.0.1", detected: true, model: "qwen3-32b" })] });
    const poll = (id: string) =>
      ctx.service.onDriverEvent({ type: "setup-event", setupId: id, runId: null, state: "stopped", exitCode: null, pid: null, pgid: null, error: null }, ids.head);
    await poll(loose.id);
    expect((await ctx.service.get(loose.id))!.status).toBe("stopped");
    await poll(exact.id);
    expect((await ctx.service.get(exact.id))!.status).toBe("running");
    expect((await ctx.service.get(exact.id))!.health).toBe("healthy");
    await h.db.delete(setups).where(inArray(setups.id, [loose.id, exact.id]));
  });

  describe("engine provenance (IRI-189/191)", () => {
    const base = {
      kind: "single" as const,
      nodes: [],
      scriptStart: "/s/start.sh",
      scriptStop: "/s/stop.sh",
      env: { modelName: false, port: false, extraArgs: "", modelPath: false, custom: {} },
    };
    const listener = { pid: 4242, startTime: 77, inode: 9, scope: null, container: null };
    const poll = (id: string) =>
      ctx.service.onDriverEvent({ type: "setup-event", setupId: id, runId: null, state: "stopped", exitCode: null, pid: null, pgid: null, error: null }, ids.head);
    const startAndAck = async (id: string): Promise<void> => {
      const before = ctx.sent.length;
      const starting = ctx.service.start(id);
      await waitFor(() => ctx.sent.slice(before).some((s) => s.msg.type === "setup-start" && s.msg.setupId === id));
      ctx.service.onDriverAck({ type: "setup-ack", setupId: id, ok: true, error: null }, ids.head);
      await starting;
    };

    it("sends the serving port with every start", async () => {
      const row = await ctx.service.create({ ...base, headNodeId: ids.head, name: "serve-port", model: "Serve-Port", port: 9190 });
      await startAndAck(row.id);
      const frame = ctx.sent.filter((s) => s.msg.type === "setup-start" && s.msg.setupId === row.id).pop()!;
      expect(frame.msg.servePort).toBe(9190);
      await h.db.delete(setups).where(eq(setups.id, row.id));
    });

    it("the agent's word on who launched the engine beats model ids", async () => {
      // A runs its own loosely-named model; parked B declares the exact id.
      const a = await ctx.service.create({ ...base, headNodeId: ids.head, name: "prov-a", model: "Qwen3", port: 9191 });
      const b = await ctx.service.create({ ...base, headNodeId: ids.head, name: "prov-b", model: "Qwen3-32B", port: 9191 });
      await startAndAck(a.id);
      rings.pushLlm(ids.head, {
        serverTimeMs: Date.now(),
        ports: [makeLlmPort({ port: 9191, host: "127.0.0.1", detected: true, model: "qwen3-32b", origin: "irori", originSetupId: a.id, listener })],
      });
      await ctx.service.tick();
      await poll(a.id);
      await poll(b.id);
      expect((await ctx.service.get(a.id))!.health).toBe("healthy");
      expect((await ctx.service.get(b.id))!.status).toBe("stopped");
      await h.db.delete(setups).where(inArray(setups.id, [a.id, b.id]));
    });

    it("an engine started outside Irori is never adopted silently; Adopt takes it over", async () => {
      ctx.provenance.add(ids.head);
      try {
        const glm = await ctx.service.create({ ...base, headNodeId: ids.head, name: "ext-glm", model: "GLM-5.3-Flash-EXL3", port: 9192 });
        const ds = await ctx.service.create({ ...base, headNodeId: ids.head, name: "ext-ds", model: "DeepSeek-V4.1-Flash-1017", port: 9192, env: { modelName: false, port: true, extraArgs: "", modelPath: false, custom: { DS_FEATURE: "on" } } });
        await startAndAck(glm.id);
        // GLM killed by hand; DeepSeek started by hand: the agent says external.
        const external = () =>
          rings.pushLlm(ids.head, {
            serverTimeMs: Date.now(),
            ports: [makeLlmPort({ port: 9192, host: "127.0.0.1", detected: true, model: "deepseek-v4.1-flash-1017", origin: "external", listener })],
          });
        external();
        await ctx.service.tick();
        expect((await ctx.service.get(glm.id))!.lastError).toContain("started outside Irori");
        await poll(glm.id);
        const glmAfter = (await ctx.service.get(glm.id))!;
        expect(glmAfter.status).toBe("stopped");
        expect(glmAfter.lastError).toContain("started outside Irori");
        // DeepSeek declares the model but did not launch it: not adopted.
        await poll(ds.id);
        expect((await ctx.service.get(ds.id))!.status).toBe("stopped");
        // Start refuses, pointing at Adopt.
        await expect(ctx.service.start(ds.id)).rejects.toThrowError(/started outside Irori — adopt it from this setup/);
        await expect(ctx.service.start(glm.id)).rejects.toThrowError(/stop it first, or pick another port/);
        // A setup whose model it is not cannot adopt it.
        await expect(ctx.service.adopt(glm.id)).rejects.toThrowError(/adopt refused/);

        // Adopt: the agent is asked to record exactly the listener the hub saw.
        const before = ctx.sent.length;
        const adopting = ctx.service.adopt(ds.id);
        await waitFor(() => ctx.sent.slice(before).some((s) => s.msg.type === "setup-adopt"));
        const frame = ctx.sent.slice(before).find((s) => s.msg.type === "setup-adopt")!;
        expect(frame.msg).toMatchObject({ setupId: ds.id, servePort: 9192, env: { DS_FEATURE: "on", PORT: "9192" }, expect: { pid: 4242, startTime: 77 } });
        ctx.service.onDriverAck({ type: "setup-ack", setupId: ds.id, ok: true, error: null }, ids.head);
        const adopted = await adopting;
        expect(adopted).toMatchObject({ status: "running", health: "healthy" });
        // From then on the agent reports it as DeepSeek's.
        rings.pushLlm(ids.head, {
          serverTimeMs: Date.now(),
          ports: [makeLlmPort({ port: 9192, host: "127.0.0.1", detected: true, model: "deepseek-v4.1-flash-1017", origin: "irori", originSetupId: ds.id, listener })],
        });
        await ctx.service.tick();
        await poll(ds.id);
        expect((await ctx.service.get(ds.id))!.health).toBe("healthy");
        // Adopting a running setup is refused.
        await expect(ctx.service.adopt(ds.id)).rejects.toThrowError(SetupBusyError);
        await h.db.delete(setups).where(inArray(setups.id, [glm.id, ds.id]));
      } finally {
        ctx.provenance.delete(ids.head);
      }
    });

    it("review fixes: rollout auto-adopt, adoption grace, one request at a time, capture refused, no loan to external, unknown launcher", async () => {
      ctx.provenance.add(ids.head);
      try {
        // F2: a row serving its model by IRI-187 rules when its agent starts
        // reporting provenance is adopted once, not demoted.
        const rolled = await ctx.service.create({ ...base, headNodeId: ids.head, name: "rollout", model: "Roll-Model", port: 9194 });
        await startAndAck(rolled.id);
        rings.pushLlm(ids.head, { serverTimeMs: Date.now(), ports: [makeLlmPort({ port: 9194, host: "127.0.0.1", detected: true, model: "roll-model" })] });
        await ctx.service.tick();
        expect((await ctx.service.get(rolled.id))!.health).toBe("healthy");
        const before = ctx.sent.length;
        // The engine predates the running agent (launched by the older one).
        const legacy = { ...listener, predatesAgent: true };
        rings.pushLlm(ids.head, { serverTimeMs: Date.now(), ports: [makeLlmPort({ port: 9194, host: "127.0.0.1", detected: true, model: "roll-model", origin: "external", listener: legacy })] });
        await ctx.service.tick();
        await waitFor(() => ctx.sent.slice(before).some((s) => s.msg.type === "setup-adopt" && s.msg.setupId === rolled.id));
        // F7: while that adoption waits for the agent, no second request.
        await expect(ctx.service.adopt(rolled.id)).rejects.toThrowError(SetupBusyError);
        // Meanwhile neither the watcher nor a poll demotes the row.
        await ctx.service.tick();
        await poll(rolled.id);
        expect((await ctx.service.get(rolled.id))).toMatchObject({ status: "running", health: "healthy" });
        ctx.service.onDriverAck({ type: "setup-ack", setupId: rolled.id, ok: true, error: null }, ids.head);
        await waitFor(async () => {
          // F8: the pass from before the adoption still says external — ignored.
          await ctx.service.tick();
          await poll(rolled.id);
          return true;
        });
        expect((await ctx.service.get(rolled.id))).toMatchObject({ status: "running", health: "healthy" });

        // F9: a capture setup cannot adopt.
        const cap = await ctx.service.create({ ...base, headNodeId: ids.head, name: "capture", model: "Cap-Model", port: 9195, captureProxy: true });
        rings.pushLlm(ids.head, { serverTimeMs: Date.now(), ports: [makeLlmPort({ port: 9195, host: "127.0.0.1", detected: true, model: "cap-model", origin: "external", listener })] });
        await expect(ctx.service.adopt(cap.id)).rejects.toThrowError(/usage capture cannot adopt/);

        // F6: an external engine is never lent a stopped setup's token.
        const lender = await ctx.service.create({ ...base, headNodeId: ids.head, name: "no-loan", model: "Loan-Model", port: 9196, apiKey: "sk-no-loan" });
        rings.pushLlm(ids.head, { serverTimeMs: Date.now(), ports: [makeLlmPort({ port: 9196, host: "127.0.0.1", detected: true, model: null, origin: "external", listener })] });
        await ctx.service.tick();
        expect((await ctx.service.engineApiKeys(ids.head)).has(9196)).toBe(false);

        // F10: an engine Irori launched for a setup not on this port is nobody's.
        const parked = await ctx.service.create({ ...base, headNodeId: ids.head, name: "ghost-port", model: "Ghost-Model", port: 9197 });
        rings.pushLlm(ids.head, {
          serverTimeMs: Date.now(),
          ports: [makeLlmPort({ port: 9197, host: "127.0.0.1", detected: true, model: "ghost-model", origin: "irori", originSetupId: randomUUID(), listener })],
        });
        await poll(parked.id);
        expect((await ctx.service.get(parked.id))!.status).toBe("stopped");
        await h.db.delete(setups).where(inArray(setups.id, [rolled.id, cap.id, lender.id, parked.id]));
      } finally {
        ctx.provenance.delete(ids.head);
      }
    });

    it("rollout adoption: never a post-upgrade engine, never retried after a failure; exits respect provenance (review N1/N2)", async () => {
      ctx.provenance.add(ids.head);
      try {
        const row = await ctx.service.create({ ...base, headNodeId: ids.head, name: "no-silent", model: "Silent-Model", port: 9199 });
        await startAndAck(row.id);
        rings.pushLlm(ids.head, { serverTimeMs: Date.now(), ports: [makeLlmPort({ port: 9199, host: "127.0.0.1", detected: true, model: "silent-model" })] });
        await ctx.service.tick();
        expect((await ctx.service.get(row.id))!.health).toBe("healthy");
        // N2: a fast hand restart after the upgrade (younger than the agent).
        let before = ctx.sent.length;
        rings.pushLlm(ids.head, { serverTimeMs: Date.now(), ports: [makeLlmPort({ port: 9199, host: "127.0.0.1", detected: true, model: "silent-model", origin: "external", listener })] });
        await ctx.service.tick();
        expect(ctx.sent.slice(before).some((s) => s.msg.type === "setup-adopt")).toBe(false);
        expect((await ctx.service.get(row.id))!.health).toBe("foreign");

        // N1: an older engine whose automatic adoption the agent refuses is
        // tried once, then the row follows the normal rules.
        await h.db.update(setups).set({ health: "healthy", lastError: null }).where(eq(setups.id, row.id));
        const legacy = { ...listener, pid: 5151, predatesAgent: true };
        rings.pushLlm(ids.head, { serverTimeMs: Date.now(), ports: [makeLlmPort({ port: 9199, host: "127.0.0.1", detected: true, model: "silent-model", origin: "external", listener: legacy })] });
        before = ctx.sent.length;
        await ctx.service.tick();
        await waitFor(() => ctx.sent.slice(before).some((s) => s.msg.type === "setup-adopt"));
        ctx.service.onDriverAck({ type: "setup-ack", setupId: row.id, ok: false, error: "stop script is not executable" }, ids.head);
        await new Promise((r) => setTimeout(r, 50));
        before = ctx.sent.length;
        await ctx.service.tick();
        await ctx.service.tick();
        expect(ctx.sent.slice(before).filter((s) => s.msg.type === "setup-adopt")).toHaveLength(0);
        expect((await ctx.service.get(row.id))!.health).toBe("foreign");
        await poll(row.id);
        expect((await ctx.service.get(row.id))!.status).toBe("stopped");
        await h.db.delete(setups).where(eq(setups.id, row.id));

        // N2: a start whose script exits 0 while an external engine answers is not running.
        const ex = await ctx.service.create({ ...base, headNodeId: ids.head, name: "exit-external", model: "Exit-Model", port: 9200 });
        rings.pushLlm(ids.head, { serverTimeMs: Date.now() - 60_000, ports: [makeLlmPort({ port: 9200, host: "127.0.0.1", detected: false, model: null })] });
        await startAndAck(ex.id);
        rings.pushLlm(ids.head, { serverTimeMs: Date.now(), ports: [makeLlmPort({ port: 9200, host: "127.0.0.1", detected: true, model: "exit-model", origin: "external", listener })] });
        await ctx.service.onDriverEvent({ type: "setup-event", setupId: ex.id, runId: null, state: "stopped", exitCode: 0, pid: 1, pgid: 1, error: null }, ids.head);
        expect((await ctx.service.get(ex.id))!.status).toBe("stopped");
        await h.db.delete(setups).where(eq(setups.id, ex.id));
      } finally {
        ctx.provenance.delete(ids.head);
      }
    });

    it("two adopts issued together: the second is refused at once (review N4)", async () => {
      ctx.provenance.add(ids.head);
      const row = await ctx.service.create({ ...base, headNodeId: ids.head, name: "together", model: "Together-Model", port: 9201 });
      try {
        rings.pushLlm(ids.head, { serverTimeMs: Date.now(), ports: [makeLlmPort({ port: 9201, host: "127.0.0.1", detected: true, model: "together-model", origin: "external", listener })] });
        const both = Promise.allSettled([ctx.service.adopt(row.id), ctx.service.adopt(row.id)]);
        await waitFor(() => ctx.sent.some((s) => s.msg.type === "setup-adopt" && s.msg.setupId === row.id));
        ctx.service.onDriverAck({ type: "setup-ack", setupId: row.id, ok: true, error: null }, ids.head);
        const results = await both;
        // Exactly one went to the agent and won; the other was refused at once.
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        const refused = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
        expect(String(refused.reason)).toMatch(/waiting for the agent/);
        expect(ctx.sent.filter((s) => s.msg.type === "setup-adopt" && s.msg.setupId === row.id)).toHaveLength(1);
        expect((await ctx.service.get(row.id))!.status).toBe("running");
      } finally {
        ctx.provenance.delete(ids.head);
        await h.db.delete(setups).where(eq(setups.id, row.id));
      }
    });

    it("one agent request per setup at a time: a second adopt or start while one waits is refused (review F7)", async () => {
      ctx.provenance.add(ids.head);
      const row = await ctx.service.create({ ...base, headNodeId: ids.head, name: "one-at-a-time", model: "Once-Model", port: 9198 });
      try {
        rings.pushLlm(ids.head, { serverTimeMs: Date.now(), ports: [makeLlmPort({ port: 9198, host: "127.0.0.1", detected: true, model: "once-model", origin: "external", listener })] });
        const before = ctx.sent.length;
        const first = ctx.service.adopt(row.id);
        await waitFor(() => ctx.sent.slice(before).some((s) => s.msg.type === "setup-adopt"));
        await expect(ctx.service.adopt(row.id)).rejects.toThrowError(/waiting for the agent/);
        await expect(ctx.service.start(row.id)).rejects.toThrowError(/waiting for the agent/);
        ctx.service.onDriverAck({ type: "setup-ack", setupId: row.id, ok: true, error: null }, ids.head);
        expect((await first).status).toBe("running");
      } finally {
        ctx.provenance.delete(ids.head);
        await h.db.delete(setups).where(eq(setups.id, row.id));
      }
    });

    describe("an engine Irori launched for a setup is that setup's whatever the model ids say (IR-339)", () => {
      const declared = "Qwen3.8-Flash-Next-FP4-Local"; // copied from another setup
      const served = "glm-5.3-flash-atlas";
      const note = `serving ${served}; this setup declares ${declared}`;
      const push = (port: number, o: Record<string, unknown>) =>
        rings.pushLlm(ids.head, { serverTimeMs: Date.now(), ports: [makeLlmPort({ port, host: "127.0.0.1", detected: true, model: served, listener, ...o })] });
      const exited = (id: string) =>
        ctx.service.onDriverEvent({ type: "setup-event", setupId: id, runId: null, state: "stopped", exitCode: 0, pid: 10, pgid: 10, error: null }, ids.head);

      it("the daemonizing start script's exit keeps it running, with a mismatch note (never a silent stop)", async () => {
        const row = await ctx.service.create({ ...base, headNodeId: ids.head, name: "prov-mismatch-exit", model: declared, port: 9194 });
        try {
          await startAndAck(row.id);
          push(9194, { origin: "irori", originSetupId: row.id });
          // The production sequence: the script exits before any health tick.
          await exited(row.id);
          let got = (await ctx.service.get(row.id))!;
          expect(got.status).toBe("running");
          expect(got.health).toBe("healthy");
          expect(got.lastError).toBe(note);

          // Driver-truth polls and health ticks hold it, note and all.
          await poll(row.id);
          await ctx.service.tick();
          got = (await ctx.service.get(row.id))!;
          expect([got.status, got.health, got.lastError]).toEqual(["running", "healthy", note]);

          // Correcting the setup's model clears the note on the next tick. (The
          // patch API does not edit `model`; the row is corrected directly.)
          await h.db.update(setups).set({ model: served }).where(eq(setups.id, row.id));
          await ctx.service.tick();
          got = (await ctx.service.get(row.id))!;
          expect([got.status, got.health, got.lastError]).toEqual(["running", "healthy", null]);
        } finally {
          await h.db.delete(setups).where(eq(setups.id, row.id));
        }
      });

      it("the health tick promotes a starting row on it instead of flagging a foreign engine", async () => {
        const row = await ctx.service.create({ ...base, headNodeId: ids.head, name: "prov-mismatch-tick", model: declared, port: 9195 });
        try {
          await startAndAck(row.id);
          push(9195, { origin: "irori", originSetupId: row.id });
          await ctx.service.tick();
          const got = (await ctx.service.get(row.id))!;
          expect([got.status, got.health, got.lastError]).toEqual(["running", "healthy", note]);
        } finally {
          await h.db.delete(setups).where(eq(setups.id, row.id));
        }
      });

      it("Start adopts it instead of refusing its own engine, and launches nothing", async () => {
        const row = await ctx.service.create({ ...base, headNodeId: ids.head, name: "prov-mismatch-start", model: declared, port: 9196 });
        try {
          push(9196, { origin: "irori", originSetupId: row.id });
          const before = ctx.sent.length;
          const adopted = await ctx.service.start(row.id);
          expect([adopted.status, adopted.health, adopted.lastError]).toEqual(["running", "healthy", note]);
          expect(ctx.sent.slice(before).some((m) => m.msg.type === "setup-start")).toBe(false);
        } finally {
          await h.db.delete(setups).where(eq(setups.id, row.id));
        }
      });

      it("unchanged without proof: unknown provenance or another setup's engine still needs the model", async () => {
        const unknown = await ctx.service.create({ ...base, headNodeId: ids.head, name: "prov-unknown", model: declared, port: 9217 });
        const other = await ctx.service.create({ ...base, headNodeId: ids.head, name: "prov-other", model: declared, port: 9218 });
        try {
          await startAndAck(unknown.id);
          push(9217, { origin: "unknown", originSetupId: null });
          await exited(unknown.id);
          expect((await ctx.service.get(unknown.id))!.status).toBe("stopped");

          await startAndAck(other.id);
          push(9218, { origin: "irori", originSetupId: randomUUID() });
          await exited(other.id);
          expect((await ctx.service.get(other.id))!.status).toBe("stopped");
        } finally {
          await h.db.delete(setups).where(inArray(setups.id, [unknown.id, other.id]));
        }
      });

      it("drops the note once the engine is gone: the real reason shows, a demoted row keeps no stale note (review F1)", async () => {
        const row = await ctx.service.create({ ...base, headNodeId: ids.head, name: "prov-mismatch-gone", model: declared, port: 9220 });
        try {
          await startAndAck(row.id);
          push(9220, { origin: "irori", originSetupId: row.id });
          await ctx.service.tick();
          expect((await ctx.service.get(row.id))!.lastError).toBe(note);

          rings.pushLlm(ids.head, { serverTimeMs: Date.now(), ports: [makeLlmPort({ port: 9220, host: "127.0.0.1", detected: false, model: null })] });
          await ctx.service.tick();
          let got = (await ctx.service.get(row.id))!;
          expect([got.status, got.health, got.lastError]).toEqual(["running", "timeout", "engine stopped answering on port 9220"]);

          // Put the note back, then let the driver-truth poll demote the row
          // with nothing answering: the note about a gone engine is dropped.
          await h.db.update(setups).set({ lastError: note }).where(eq(setups.id, row.id));
          await poll(row.id);
          got = (await ctx.service.get(row.id))!;
          expect([got.status, got.lastError]).toEqual(["stopped", null]);
        } finally {
          await h.db.delete(setups).where(eq(setups.id, row.id));
        }
      });

      it("a row an older hub left stopped recovers on the next driver-truth poll", async () => {
        const row = await ctx.service.create({ ...base, headNodeId: ids.head, name: "prov-mismatch-recover", model: declared, port: 9221 });
        try {
          await h.db.update(setups).set({ status: "stopped", lastStartedAt: new Date() }).where(eq(setups.id, row.id));
          push(9221, { origin: "irori", originSetupId: row.id });
          await poll(row.id);
          const got = (await ctx.service.get(row.id))!;
          expect([got.status, got.health, got.lastError]).toEqual(["running", "healthy", note]);
        } finally {
          await h.db.delete(setups).where(eq(setups.id, row.id));
        }
      });

      it("Start still refuses an engine Irori launched for a different setup", async () => {
        // A fresh row (no stop settling on the port, which launches by design).
        const row = await ctx.service.create({ ...base, headNodeId: ids.head, name: "prov-not-mine", model: declared, port: 9219 });
        try {
          push(9219, { origin: "irori", originSetupId: randomUUID() });
          await expect(ctx.service.start(row.id)).rejects.toThrowError(/already answering glm-5.3-flash-atlas/);
        } finally {
          await h.db.delete(setups).where(eq(setups.id, row.id));
        }
      });
    });

    it("Adopt refuses an old agent, a stale pass, an Irori engine, and an agent nack", async () => {
      const row = await ctx.service.create({ ...base, headNodeId: ids.head, name: "adopt-refusals", model: "Adopt-R", port: 9193 });
      const push = (o: Record<string, unknown>, at = Date.now()) =>
        rings.pushLlm(ids.head, { serverTimeMs: at, ports: [makeLlmPort({ port: 9193, host: "127.0.0.1", detected: true, model: "adopt-r", listener, ...o })] });
      push({ origin: "external" });
      await expect(ctx.service.adopt(row.id)).rejects.toThrowError(/predates engine provenance/);
      ctx.provenance.add(ids.head);
      try {
        push({ origin: "external" }, Date.now() - 60_000);
        await expect(ctx.service.adopt(row.id)).rejects.toThrowError(/nothing to adopt/);
        push({ origin: "irori", originSetupId: row.id });
        await expect(ctx.service.adopt(row.id)).rejects.toThrowError(/not started outside Irori/);
        push({ origin: "external" });
        const before = ctx.sent.length;
        const adopting = ctx.service.adopt(row.id);
        await waitFor(() => ctx.sent.slice(before).some((s) => s.msg.type === "setup-adopt"));
        ctx.service.onDriverAck({ type: "setup-ack", setupId: row.id, ok: false, error: "a different process now holds :9193" }, ids.head);
        await expect(adopting).rejects.toThrowError(/different process/);
        expect((await ctx.service.get(row.id))!.status).toBe("stopped");
      } finally {
        ctx.provenance.delete(ids.head);
        await h.db.delete(setups).where(eq(setups.id, row.id));
      }
    });
  });

  it("start adopts an engine already serving the setup's model and refuses an unmanaged one (IRI-186/187)", async () => {
    const base = {
      kind: "single" as const,
      headNodeId: ids.head,
      nodes: [],
      scriptStart: "/s/start.sh",
      scriptStop: "/s/stop.sh",
      env: { modelName: false, port: false, extraArgs: "", modelPath: false, custom: {} },
    };
    const row = await ctx.service.create({ ...base, name: "adopt-me", model: "Adopt-Model", port: 9185 });
    // A probe pass from before a reboot (rings outlive reconnects) is no basis
    // to adopt or refuse: Start launches as before.
    const stale = await ctx.service.create({ ...base, name: "stale-snap", model: "Stale-Model", port: 9186 });
    rings.pushLlm(ids.head, { serverTimeMs: Date.now() - 120_000, ports: [makeLlmPort({ port: 9186, host: "127.0.0.1", detected: true, model: "stale-model" })] });
    const launching = ctx.service.start(stale.id);
    await waitFor(() => ctx.sent.some((s) => (s.msg as { type?: string }).type === "setup-start" && (s.msg as { setupId?: string }).setupId === stale.id));
    ctx.service.onDriverAck({ type: "setup-ack", setupId: stale.id, ok: true, error: null }, ids.head);
    expect((await launching).status).toBe("starting");
    const before = ctx.sent.length;

    rings.pushLlm(ids.head, { serverTimeMs: Date.now(), ports: [makeLlmPort({ port: 9185, host: "127.0.0.1", detected: true, model: "someone-else-7b" })] });
    await expect(ctx.service.start(row.id)).rejects.toThrowError(/already answering someone-else-7b/);

    rings.pushLlm(ids.head, { serverTimeMs: Date.now(), ports: [makeLlmPort({ port: 9185, host: "127.0.0.1", detected: true, model: "adopt-model" })] });
    const adopted = await ctx.service.start(row.id);
    expect(adopted.status).toBe("running");
    expect(adopted.health).toBe("healthy");
    // Nothing was launched: a second process could only fail to bind the port.
    expect(ctx.sent.slice(before).some((s) => (s.msg as { type?: string }).type === "setup-start")).toBe(false);
    // The adoption counts as this row's start (owner ties, F4).
    expect(adopted.lastStartedAt).not.toBeNull();
    await h.db.delete(setups).where(inArray(setups.id, [row.id, stale.id]));
  });

  it("probe truth never promotes the sibling that never started (IR-155)", async () => {
    const base = {
      kind: "single" as const,
      headNodeId: ids.head,
      nodes: [],
      scriptStart: "/s/start.sh",
      scriptStop: "/s/stop.sh",
      env: { modelName: false, port: false, extraArgs: "", modelPath: false, custom: {} },
    };
    // Both rows exist while stopped (the pre-guard shape the live fleet hit:
    // TP2 and TP3 both declaring DGX-1:8081 + GLM-5.3).
    const owner = await ctx.service.create({ ...base, name: "own-port", model: "Own-Port", port: 9161 });
    const phantom = await ctx.service.create({ ...base, name: "phantom", model: "Own-Port", port: 9161 });

    const starting = ctx.service.start(owner.id);
    await waitFor(() => ctx.sent.some((s) => (s.msg as { type?: string }).type === "setup-start" && (s.msg as { setupId?: string }).setupId === owner.id));
    ctx.service.onDriverAck({ type: "setup-ack", setupId: owner.id, ok: true, error: null }, ids.head);
    await starting;
    rings.pushLlm(ids.head, {
      serverTimeMs: Date.now(),
      ports: [makeLlmPort({ port: 9161, host: "127.0.0.1", detected: true, model: "own-port" })],
    });
    await ctx.service.onDriverEvent({ type: "setup-event", setupId: owner.id, runId: null, state: "stopped", exitCode: 0, pid: 10, pgid: 10, error: null }, ids.head);
    expect((await ctx.service.get(owner.id))!.status).toBe("running");

    // The real engine answers, but it is NOT the phantom's: driver-gone polls
    // and the health watcher must both leave the never-started row stopped.
    const pollPhantom = () => ctx.service.onDriverEvent(
      { type: "setup-event", setupId: phantom.id, runId: null, state: "stopped", exitCode: null, pid: null, pgid: null, error: null },
      ids.head,
    );
    await pollPhantom();
    expect((await ctx.service.get(phantom.id))!.status).toBe("stopped");
    expect((await ctx.service.get(phantom.id))!.health).toBeNull();
    await ctx.service.tick();
    expect((await ctx.service.get(phantom.id))!.status).toBe("stopped");

    // The owner keeps its promotion — the fix must not demote a real engine.
    await ctx.service.onDriverEvent({ type: "setup-event", setupId: owner.id, runId: null, state: "stopped", exitCode: null, pid: null, pgid: null, error: null }, ids.head);
    const held = await ctx.service.get(owner.id);
    expect(held!.status).toBe("running");
    expect(held!.health).toBe("healthy");

    const cleanup = ctx.service.stop(owner.id);
    await waitFor(() => ctx.sent.some((s) => (s.msg as { type?: string }).type === "setup-stop" && (s.msg as { setupId?: string }).setupId === owner.id));
    ctx.service.onDriverAck({ type: "setup-ack", setupId: owner.id, ok: true, error: null }, ids.head);
    await cleanup;
  });

  it("a stopped owner still owns the port — a sibling poll must not resurrect it (IR-191)", async () => {
    const base = {
      kind: "single" as const,
      headNodeId: ids.head,
      nodes: [],
      scriptStart: "/s/start.sh",
      scriptStop: "/s/stop.sh",
      env: { modelName: false, port: false, extraArgs: "", modelPath: false, custom: {} },
    };
    const sibling = await ctx.service.create({ ...base, name: "sib-earlier", model: "Own-Port", port: 9162 });
    const owner = await ctx.service.create({ ...base, name: "owner-later", model: "Own-Port", port: 9162 });
    // The sibling ran earlier and its stop settled long ago (no stop grace).
    await h.db.update(setups).set({ lastStartedAt: new Date(Date.now() - 60_000) }).where(eq(setups.id, sibling.id));

    // The owner starts later, then stops; its engine's probe snapshot is still
    // fresh when the sibling's driver-truth poll arrives.
    const starting = ctx.service.start(owner.id);
    await waitFor(() => ctx.sent.some((s) => (s.msg as { type?: string }).type === "setup-start" && (s.msg as { setupId?: string }).setupId === owner.id));
    ctx.service.onDriverAck({ type: "setup-ack", setupId: owner.id, ok: true, error: null }, ids.head);
    await starting;
    rings.pushLlm(ids.head, {
      serverTimeMs: Date.now(),
      ports: [makeLlmPort({ port: 9162, host: "127.0.0.1", detected: true, model: "own-port" })],
    });
    const stopping = ctx.service.stop(owner.id);
    await waitFor(() => ctx.sent.some((s) => (s.msg as { type?: string }).type === "setup-stop" && (s.msg as { setupId?: string }).setupId === owner.id));
    ctx.service.onDriverAck({ type: "setup-ack", setupId: owner.id, ok: true, error: null }, ids.head);
    await stopping;
    expect((await ctx.service.get(owner.id))!.status).toBe("stopped");

    // The poll sees the still-fresh snapshot, but the owner started later: the
    // engine on the port is the owner's (winding down), not the sibling's.
    await ctx.service.onDriverEvent(
      { type: "setup-event", setupId: sibling.id, runId: null, state: "stopped", exitCode: null, pid: null, pgid: null, error: null },
      ids.head,
    );
    const after = await ctx.service.get(sibling.id);
    expect(after!.status).toBe("stopped");
    expect(after!.health).toBeNull();
  });

  it("refuses a second concurrent stop instead of overwriting its ack slot (review fix)", async () => {
    const setup = await ctx.service.create({
      name: "double-stop",
      kind: "single",
      model: "Double-Stop",
      port: 9154,
      headNodeId: ids.head,
      nodes: [],
      scriptStart: "/s/start.sh",
      scriptStop: "/s/stop.sh",
      env: { modelName: false, port: false, extraArgs: "", modelPath: false, custom: {} },
    });
    const first = ctx.service.stop(setup.id);
    await waitFor(() => ctx.sent.some((s) => (s.msg as { type?: string }).type === "setup-stop" && (s.msg as { setupId?: string }).setupId === setup.id));
    // Second request while the first awaits its ack: previously it silently
    // replaced the pending resolver, hung for the full timeout and persisted a
    // bogus "did not acknowledge" error on a row whose stop had succeeded.
    await expect(ctx.service.stop(setup.id)).rejects.toBeInstanceOf(SetupBusyError);
    ctx.service.onDriverAck({ type: "setup-ack", setupId: setup.id, ok: true, error: null }, ids.head);
    const done = await first;
    expect(done!.status).toBe("stopped");
    expect(done!.lastError).toBeNull();
  });

  it("builds staged transfers per target and chains them on job completion", async () => {
    const setup = await ctx.service.create({
      name: "transfer",
      kind: "single",
      model: "DeepSeek-V4-Flash",
      port: 8082,
      headNodeId: ids.head,
      nodes: [],
      scriptStart: "/s/start.sh",
      scriptStop: "/s/stop.sh",
      env: { modelName: false, port: false, extraArgs: "", modelPath: false, custom: {} },
    });
    ctx.catalog.set("DeepSeek-V4-Flash", { name: "DeepSeek-V4-Flash", repository: "deepseek-ai/DeepSeek-V4-Flash", runtime: "vllm", bytes: 41.5 * 1024 ** 3 });
    ctx.holders.set("DeepSeek-V4-Flash", new Set([ids.head]));

    const transfer = await ctx.service.createTransfer(setup.id, [ids.worker, ids.nas]);
    expect(transfer.stages).toHaveLength(2);
    const byTarget = new Map(transfer.stages.map((s) => [s.targetId, s]));
    // worker mounts no NAS but the head holds the model → push from the head.
    expect(byTarget.get(ids.worker)!.kind).toBe("push");
    expect(byTarget.get(ids.worker)!.nodeId).toBe(ids.head);
    expect((byTarget.get(ids.worker)!.params as { hosts: string[] }).hosts).toEqual(["spark2.lan"]);
    // NAS mounts the store → sync-local on the NAS itself.
    expect(byTarget.get(ids.nas)!.kind).toBe("sync-local");
    expect(byTarget.get(ids.nas)!.nodeId).toBe(ids.nas);

    // Stage job ids appear on the live stages array as the runner enqueues —
    // sequentially: stage 1's job only exists after stage 0 succeeded.
    await waitFor(() => transfer.stages[0]!.jobId !== null);
    for (const stage of transfer.stages) {
      await waitFor(() => stage.jobId !== null);
      await ctx.service.onJobDone(stage.nodeId, stage.jobId!, "succeeded", 0);
    }
    await waitFor(async () => {
      const persisted = (await ctx.service.transfers(setup.id)).find((t) => t.id === transfer.id);
      return persisted !== undefined && persisted.status === "succeeded";
    });
    const persisted = (await ctx.service.transfers(setup.id)).find((t) => t.id === transfer.id)!;
    expect(persisted.stages.every((s) => s.status === "succeeded")).toBe(true);
  });

  it("parses rsync progress into the running stage", async () => {
    const setup = await ctx.service.create({
      name: "progress",
      kind: "single",
      model: "Progress-Model",
      port: 8085,
      headNodeId: ids.head,
      nodes: [],
      scriptStart: "/s/start.sh",
      scriptStop: "/s/stop.sh",
      env: { modelName: false, port: false, extraArgs: "", modelPath: false, custom: {} },
    });
    ctx.catalog.set("Progress-Model", { name: "Progress-Model", repository: "org/Progress-Model", runtime: "vllm", bytes: 2048 });
    ctx.holders.set("Progress-Model", new Set([ids.head]));
    const transfer = await ctx.service.createTransfer(setup.id, [ids.nas]);
    await waitFor(() => transfer.stages[0]!.jobId !== null);
    const stage = transfer.stages[0]!;
    await ctx.service.onJobOutput(stage.nodeId, stage.jobId!, 0, " 2,713,533   45%    1.00MB/s    0:00:03");
    expect(stage.progress).toEqual({ bytes: 2713533, percent: 45, rateBytesPerSec: 1024 * 1024, etaSeconds: 3 });
    await ctx.service.onJobDone(stage.nodeId, stage.jobId!, "succeeded", 0);
    await waitFor(async () => {
      const persisted = (await ctx.service.transfers(setup.id)).find((t) => t.id === transfer.id);
      return persisted !== undefined && persisted.status === "succeeded";
    });
  });

  it("chains an HF download when the model is absent from the catalog", async () => {
    const setup = await ctx.service.create({
      name: "hfchain",
      kind: "single",
      model: "incoai/GLM-5.3-Flash-DFlash2",
      port: 8083,
      headNodeId: ids.head,
      nodes: [],
      scriptStart: "/s/start.sh",
      scriptStop: "/s/stop.sh",
      env: { modelName: false, port: false, extraArgs: "", modelPath: false, custom: {} },
    });
    const transfer = await ctx.service.createTransfer(setup.id, [ids.worker]);
    // No catalog entry, no local holder, and the worker mounts no NAS root:
    // the chain stages the store download on the NAS, then a direct HF
    // download into the worker's cache (the "pull from HF instead" path).
    expect(transfer.stages.map((s) => s.kind)).toEqual(["download-queue", "download"]);
    expect(transfer.stages[0]!.nodeId).toBe(ids.nas);
    expect((transfer.stages[0]!.params as { downloads: Array<{ source: string }> }).downloads[0]!.source).toBe("incoai/GLM-5.3-Flash-DFlash2");
  });

  it("skips only the failed target's remaining stages", async () => {
    const setup = await ctx.service.create({
      name: "skip",
      kind: "single",
      model: "Skip-Model",
      port: 8084,
      headNodeId: ids.head,
      nodes: [],
      scriptStart: "/s/start.sh",
      scriptStop: "/s/stop.sh",
      env: { modelName: false, port: false, extraArgs: "", modelPath: false, custom: {} },
    });
    ctx.catalog.set("Skip-Model", { name: "Skip-Model", repository: "org/Skip-Model", runtime: "vllm", bytes: 1024 });
    ctx.holders.set("Skip-Model", new Set([ids.head]));
    const transfer = await ctx.service.createTransfer(setup.id, [ids.worker, ids.nas]);
    expect(transfer.stages).toHaveLength(2);
    // Two-pass order: the NAS sync runs first; the worker's push follows.
    const syncStage = transfer.stages.find((s) => s.kind === "sync-local")!;
    const pushStage = transfer.stages.find((s) => s.kind === "push")!;
    await waitFor(() => syncStage.jobId !== null);
    await ctx.service.onJobDone(syncStage.nodeId, syncStage.jobId!, "succeeded", 0);
    await waitFor(() => pushStage.jobId !== null);
    await ctx.service.onJobDone(pushStage.nodeId, pushStage.jobId!, "failed", 1);
    // push failed → the worker target is done (failed); the transfer finalizes.
    await waitFor(async () => {
      const persisted = (await ctx.service.transfers(setup.id)).find((t) => t.id === transfer.id);
      return persisted !== undefined && persisted.status === "failed";
    });
    const persisted = (await ctx.service.transfers(setup.id)).find((t) => t.id === transfer.id)!;
    expect(persisted.stages.find((s) => s.kind === "push")!.status).toBe("failed");
    expect(persisted.stages.find((s) => s.kind === "sync-local")!.status).toBe("succeeded");
  });

  it("pushes from a reachable holder instead of the NAS sync for NAS-mounting targets (IR-100)", async () => {
    // A second worker that mounts the store (the fixture spark2 mounts none).
    const spark3 = randomUUID();
    await h.db.insert(nodes).values({
      id: spark3,
      // Random suffix: the shared disposable DB keeps rows across runs and
      // nodes.name is unique.
      name: `spark3-${spark3.slice(0, 8)}`,
      kind: "spark",
      role: "worker",
      host: "spark3.lan",
      nasRoot: "/mnt/nas",
      agentTokenHash: "x",
      agentTokenEnc: "x",
    });
    extraOwned.push(spark3);
    const setup = await ctx.service.create({
      name: "cx7",
      kind: "single",
      model: "CX7-Model",
      port: 9006,
      headNodeId: ids.head,
      nodes: [],
      scriptStart: "/s/start.sh",
      scriptStop: "/s/stop.sh",
      env: { modelName: false, port: false, extraArgs: "", modelPath: false, custom: {} },
    });
    ctx.catalog.set("CX7-Model", { name: "CX7-Model", repository: "org/CX7-Model", runtime: "vllm", bytes: 1024 });
    // The model is on the store AND the online head holds it locally: the
    // NAS-mounting target pushes from the head over the CX7 fabric instead of
    // syncing from the NAS. The store node's own sync (local disk) is untouched.
    ctx.holders.set("CX7-Model", new Set([ids.head]));
    const transfer = await ctx.service.createTransfer(setup.id, [spark3, ids.nas]);
    const byTarget = new Map(transfer.stages.map((s) => [s.targetId, s]));
    expect(byTarget.get(spark3)!.kind).toBe("push");
    expect(byTarget.get(spark3)!.nodeId).toBe(ids.head);
    expect((byTarget.get(spark3)!.params as { hosts: string[] }).hosts).toEqual(["spark3.lan"]);
    // The NAS (store node) still syncs onto itself — a local disk copy.
    expect(byTarget.get(ids.nas)!.kind).toBe("sync-local");
    expect(byTarget.get(ids.nas)!.nodeId).toBe(ids.nas);
  });

  it("dials push destinations as user@host when the target has a cache user (IR-101)", async () => {
    const spark4 = randomUUID();
    await h.db.insert(nodes).values({
      id: spark4,
      name: `spark4-${spark4.slice(0, 8)}`,
      kind: "spark",
      role: "worker",
      host: "spark4.lan",
      nasRoot: "/mnt/nas",
      cacheUser: "operator",
      agentTokenHash: "x",
      agentTokenEnc: "x",
    });
    extraOwned.push(spark4);
    const setup = await ctx.service.create({
      name: "cx7-user",
      kind: "single",
      model: "CX7-User-Model",
      port: 9007,
      headNodeId: ids.head,
      nodes: [],
      scriptStart: "/s/start.sh",
      scriptStop: "/s/stop.sh",
      env: { modelName: false, port: false, extraArgs: "", modelPath: false, custom: {} },
    });
    ctx.catalog.set("CX7-User-Model", { name: "CX7-User-Model", repository: "org/CX7-User-Model", runtime: "vllm", bytes: 1024 });
    ctx.holders.set("CX7-User-Model", new Set([ids.head]));
    const transfer = await ctx.service.createTransfer(setup.id, [spark4]);
    expect(transfer.stages).toHaveLength(1);
    expect(transfer.stages[0]!.kind).toBe("push");
    expect((transfer.stages[0]!.params as { hosts: string[] }).hosts).toEqual(["operator@spark4.lan"]);
  });

  it("a push stage the hub repairs continues on the re-push (IRI-178)", async () => {
    const setup = await ctx.service.create({
      name: "repaired-push",
      kind: "single",
      model: "Repair-Model",
      port: 9178,
      headNodeId: ids.head,
      nodes: [],
      scriptStart: "/s/start.sh",
      scriptStop: "/s/stop.sh",
      env: { modelName: false, port: false, extraArgs: "", modelPath: false, custom: {} },
    });
    ctx.catalog.set("Repair-Model", { name: "Repair-Model", repository: "org/Repair-Model", runtime: "vllm", bytes: 1024 });
    ctx.holders.set("Repair-Model", new Set([ids.head]));
    const persisted = async (id: string) => (await ctx.service.transfers(setup.id)).find((t) => t.id === id)!;

    // Repaired: the failed preflight is not the stage's result.
    const transfer = await ctx.service.createTransfer(setup.id, [ids.worker]);
    const stage = transfer.stages[0]!;
    expect(stage.kind).toBe("push");
    await waitFor(() => stage.jobId !== null);
    const first = stage.jobId!;
    // Let the runner's own write of the first job id land before the re-key.
    await waitFor(async () => (await persisted(transfer.id)).stages[0]!.jobId === first);
    ctx.repairing.add(first);
    await ctx.service.onJobDone(stage.nodeId, first, "failed", 1);
    expect(stage.status).toBe("running");
    const rerun = randomUUID();
    ctx.repairing.delete(first);
    await ctx.service.onPushRemediated(first, { retryJobId: rerun });
    expect(stage.jobId).toBe(rerun);
    expect(stage.status).toBe("running");
    expect((await persisted(transfer.id)).stages[0]!.jobId).toBe(rerun);
    // The old job id no longer owns the stage; the re-run settles it.
    await ctx.service.onJobDone(stage.nodeId, first, "failed", 1);
    expect(stage.status).toBe("running");
    await ctx.service.onJobDone(stage.nodeId, rerun, "succeeded", 0);
    await waitFor(async () => (await persisted(transfer.id)).status === "succeeded");

    // The repair gave up: the stage fails with the reason.
    const second = await ctx.service.createTransfer(setup.id, [ids.worker]);
    const stage2 = second.stages[0]!;
    await waitFor(() => stage2.jobId !== null);
    ctx.repairing.add(stage2.jobId!);
    await ctx.service.onJobDone(stage2.nodeId, stage2.jobId!, "failed", 1);
    expect(stage2.status).toBe("running");
    ctx.repairing.delete(stage2.jobId!);
    await ctx.service.onPushRemediated(stage2.jobId!, { reason: "transfer-key-authorize on the destination did not succeed" });
    await waitFor(async () => (await persisted(second.id)).status === "failed");
    expect((await persisted(second.id)).stages[0]!.error).toBe("push repair stopped: transfer-key-authorize on the destination did not succeed");

    // Cancelled while the hub repairs: the re-run is stopped, not started.
    const cancelled = await ctx.service.createTransfer(setup.id, [ids.worker]);
    const stage3 = cancelled.stages[0]!;
    await waitFor(() => stage3.jobId !== null);
    const failedJob = stage3.jobId!;
    ctx.repairing.add(failedJob);
    await ctx.service.onJobDone(stage3.nodeId, failedJob, "failed", 1);
    ctx.canceled.length = 0;
    expect(await ctx.service.cancelTransfer(cancelled.id)).toBe(true);
    expect(ctx.canceled).toEqual([]); // the failed job has nothing to cancel
    const rerun3 = randomUUID();
    ctx.repairing.delete(failedJob);
    await ctx.service.onPushRemediated(failedJob, { retryJobId: rerun3 });
    expect(ctx.canceled).toEqual([rerun3]);
    await ctx.service.onJobDone(stage3.nodeId, rerun3, "canceled", null);
    await waitFor(async () => (await persisted(cancelled.id)).status === "canceled");
    // …and a repair that gives up after the cancel reads as canceled too.
    const cancelled2 = await ctx.service.createTransfer(setup.id, [ids.worker]);
    await waitFor(() => cancelled2.stages[0]!.jobId !== null);
    const failed2 = cancelled2.stages[0]!.jobId!;
    ctx.repairing.add(failed2);
    await ctx.service.onJobDone(ids.head, failed2, "failed", 1);
    await ctx.service.cancelTransfer(cancelled2.id);
    ctx.repairing.delete(failed2);
    await ctx.service.onPushRemediated(failed2, { reason: "x" });
    await waitFor(async () => (await persisted(cancelled2.id)).status === "canceled");

    // Not under repair: a failed push fails the stage at once, as before.
    const third = await ctx.service.createTransfer(setup.id, [ids.worker]);
    await waitFor(() => third.stages[0]!.jobId !== null);
    await ctx.service.onJobDone(third.stages[0]!.nodeId, third.stages[0]!.jobId!, "failed", 1);
    await waitFor(async () => (await persisted(third.id)).status === "failed");
    // An outcome for a job that is no transfer stage is ignored.
    await expect(ctx.service.onPushRemediated(randomUUID(), { retryJobId: randomUUID() })).resolves.toBeUndefined();
  });

  it("pushes only over the fabric, in waves through the node between (IRI-177)", async () => {
    const mk = async (label: string, nasRoot: string | null): Promise<string> => {
      const id = randomUUID();
      const name = `${label}-${id.slice(0, 8)}`;
      await h.db.insert(nodes).values({ id, name, kind: "spark", role: "worker", host: `${name}.lan`, nasRoot, agentTokenHash: "x", agentTokenEnc: "x" });
      extraOwned.push(id);
      return id;
    };
    const mid = await mk("mid", null);
    const far = await mk("far", null);
    const mounted = await mk("mounted", "/mnt/nas");
    const setup = await ctx.service.create({
      name: "fabric-only",
      kind: "single",
      model: "Ring-Model",
      port: 9177,
      headNodeId: ids.head,
      nodes: [],
      scriptStart: "/s/start.sh",
      scriptStop: "/s/stop.sh",
      env: { modelName: false, port: false, extraArgs: "", modelPath: false, custom: {} },
    });
    ctx.catalog.set("Ring-Model", { name: "Ring-Model", repository: "org/Ring-Model", runtime: "vllm", bytes: 1024 });
    ctx.holders.set("Ring-Model", new Set([ids.head]));
    for (const id of [mid, far, mounted]) ctx.online.add(id);
    try {
      // head — mid — far: the head is not cabled to far.
      ctx.fabric.value = [[ids.head, mid], [mid, far]];
      const chained = await ctx.service.createTransfer(setup.id, [far, mid]);
      expect(chained.stages.map((s) => [s.kind, s.nodeId, s.targetId])).toEqual([
        ["push", ids.head, mid],
        ["push", mid, far],
      ]);
      expect((chained.stages[0]!.params as { jobs: number }).jobs).toBe(8); // IRI-179
      // If the first push fails, the push that depended on its target is
      // skipped with the reason instead of running against a node with no model.
      await waitFor(() => chained.stages[0]!.jobId !== null);
      await ctx.service.onJobDone(ids.head, chained.stages[0]!.jobId!, "failed", 1);
      await waitFor(async () => (await ctx.service.transfers(setup.id)).find((t) => t.id === chained.id)?.status === "failed");
      const afterFail = (await ctx.service.transfers(setup.id)).find((t) => t.id === chained.id)!;
      expect(afterFail.stages.map((s) => [s.status, s.error])).toEqual([
        ["failed", "transfer job failed"],
        ["skipped", "its source did not receive the model"],
      ]);
      // Breadth-first: a target cabled to a node that already holds the model
      // is fed by it, not chained behind a target of the same transfer
      // (ring head — mid — far — mounted — head; order must not matter).
      ctx.fabric.value = [[ids.head, mid], [mid, far], [far, mounted], [mounted, ids.head]];
      const ring = await ctx.service.createTransfer(setup.id, [mid, far, mounted]);
      expect(ring.stages.map((s) => [s.nodeId, s.targetId])).toEqual([
        [ids.head, mid],
        [ids.head, mounted],
        [mid, far],
      ]);
      for (const stage of ring.stages) {
        await waitFor(() => stage.jobId !== null);
        await ctx.service.onJobDone(stage.nodeId, stage.jobId!, "succeeded", 0);
      }
      await waitFor(async () => (await ctx.service.transfers(setup.id)).find((t) => t.id === ring.id)?.status === "succeeded");
      ctx.fabric.value = [[ids.head, mid], [mid, far]];
      // Without the node between as a target there is no push route: the
      // far node never gets a LAN push from the head.
      const alone = await ctx.service.createTransfer(setup.id, [far]);
      expect(alone.stages.map((s) => [s.kind, s.nodeId])).toEqual([["download", far]]);
      // A store-mounting target with no cabled holder syncs from the store
      // (the only transfer allowed on Ethernet) and then feeds its neighbour.
      ctx.fabric.value = [[mounted, far]];
      const viaStore = await ctx.service.createTransfer(setup.id, [far, mounted]);
      expect(viaStore.stages.map((s) => [s.kind, s.nodeId, s.targetId])).toEqual([
        ["sync-local", mounted, mounted],
        ["push", mounted, far],
      ]);
      // No topology at all: nothing is pushed.
      ctx.fabric.value = null;
      const blind = await ctx.service.createTransfer(setup.id, [mid, mounted]);
      expect(blind.stages.map((s) => [s.kind, s.targetId])).toEqual([
        ["sync-local", mounted],
        ["download", mid],
      ]);
    } finally {
      ctx.fabric.value = "mesh";
      for (const id of [mid, far, mounted]) ctx.online.delete(id);
    }
  });

  it("plans no NAS sync for a target that sees the store link as a directory (IRI-173)", async () => {
    const mk = async (name: string): Promise<string> => {
      const id = randomUUID();
      await h.db.insert(nodes).values({ id, name, kind: "spark", role: "worker", host: `${name}.lan`, nasRoot: "/mnt/nas", agentTokenHash: "x", agentTokenEnc: "x" });
      extraOwned.push(id);
      return id;
    };
    const smb = await mk(`smb-${randomUUID().slice(0, 8)}`);
    const nfs = await mk(`nfs-${randomUUID().slice(0, 8)}`);
    const setup = await ctx.service.create({
      name: "link-hidden",
      kind: "single",
      model: "Link-Model",
      port: 9173,
      headNodeId: ids.head,
      nodes: [],
      scriptStart: "/s/start.sh",
      scriptStop: "/s/stop.sh",
      env: { modelName: false, port: false, extraArgs: "", modelPath: false, custom: {} },
    });
    const model = { name: "Link-Model", repository: "org/Link-Model", runtime: "vllm", bytes: 1024 };
    ctx.catalog.set("Link-Model", model);
    const view = (unlinkedActive: string[]): InventoryStore => ({ root: "/mnt/nas", source: "catalog", warning: null, models: [model], leftovers: [], unlinkedActive });
    ctx.storeViews.set(smb, view(["Link-Model"]));
    ctx.storeViews.set(nfs, view([]));
    ctx.online.add(nfs);
    try {
    // No node holds the model locally: the NFS node syncs from the store; the
    // SMB node cannot, so it waits for the push from the node that synced.
    const transfer = await ctx.service.createTransfer(setup.id, [smb, nfs]);
    expect(transfer.stages.map((s) => [s.kind, s.targetId])).toEqual([
      ["sync-local", nfs],
      ["push", smb],
    ]);
    // Alone, with nothing to push from, there is no safe route: an HF
    // download on that node would write the store through its mount.
    const alone = await ctx.service.createTransfer(setup.id, [smb]);
    expect(alone.stages.map((s) => [s.kind, s.status, s.error])).toEqual([["noop", "failed", STORE_LINK_HIDDEN_REASON]]);
    // Nothing moved, so the transfer must not read as succeeded.
    await waitFor(async () => (await ctx.service.transfers(setup.id)).find((t) => t.id === alone.id)?.status === "failed");
    // IRI-175: a node that reports modelctl 0.25.1+ reads the update
    // journal, so the same node syncs from the store again.
    ctx.pin.value = "0.25.1";
    const pinned = await ctx.service.createTransfer(setup.id, [smb]);
    expect(pinned.stages.map((s) => [s.kind, s.targetId])).toEqual([["sync-local", smb]]);
    ctx.pin.value = "0.25.0";
    expect((await ctx.service.createTransfer(setup.id, [smb])).stages[0]!.kind).toBe("noop");
    } finally {
      ctx.online.delete(nfs);
      ctx.pin.value = null;
    }
  });

  it("streams throttled, deduped setup-log frames to the shared hub (IR-124)", async () => {
    const feedSetup = await ctx.service.create({
      name: "feed-log-setup",
      kind: "single",
      model: "Feed-Log-Model",
      port: 9124,
      headNodeId: ids.head,
      nodes: [],
      scriptStart: "/s/start.sh",
      scriptStop: "/s/stop.sh",
      env: { modelName: false, port: false, extraArgs: "", modelPath: false, custom: {} },
    });
    const sendSpy = vi.spyOn(sse, "send");
    const log = (seq: number, line: string) => ctx.service.onDriverLog({ type: "setup-log", setupId: feedSetup.id, seq, line, ts: seq }, ids.head);
    const setupLogFrames = () => sendSpy.mock.calls.map((c) => c[0]).filter((e) => e.type === "setup-log");

    await log(1, "loading weights shard 3/4");
    await log(2, "loading weights shard 3/4"); // unchanged line → skipped
    await log(3, "AVG decode 37.9 tok/s"); // <1s since the last emit → skipped
    expect(setupLogFrames()).toHaveLength(1);
    expect(setupLogFrames()[0]).toMatchObject({ type: "setup-log", nodeId: ids.head, name: "feed-log-setup", line: "loading weights shard 3/4" });

    // Real delay, not fake timers: this suite runs against the embedded
    // Postgres, whose driver wedges under vi.useFakeTimers. The throttle
    // window is Date.now()-based, so the 1.1s wait IS the behavior under test.
    await new Promise((r) => setTimeout(r, 1100));
    await log(4, "AVG decode 37.9 tok/s"); // changed line after the window → emitted
    expect(setupLogFrames()).toHaveLength(2);
    sendSpy.mockRestore();
  });

  it("relaxes the shared-feed throttle to ~10 fps while starting (IR-148)", async () => {
    const feedSetup = await ctx.service.create({
      name: "feed-fast-setup",
      kind: "single",
      model: "Feed-Fast-Model",
      port: 9148,
      headNodeId: ids.head,
      nodes: [],
      scriptStart: "/s/start.sh",
      scriptStop: "/s/stop.sh",
      env: { modelName: false, port: false, extraArgs: "", modelPath: false, custom: {} },
    });
    const sendSpy = vi.spyOn(sse, "send");
    const log = (seq: number, line: string) => ctx.service.onDriverLog({ type: "setup-log", setupId: feedSetup.id, seq, line, ts: seq }, ids.head);
    const setupLogFrames = () => sendSpy.mock.calls.map((c) => c[0]).filter((e) => e.type === "setup-log");
    // Real delay, not fake timers (same as the IR-124 test above): the
    // embedded Postgres driver wedges under vi.useFakeTimers and the
    // throttle window is Date.now()-based — the wait IS the behavior tested.
    const pause = (ms: number): Promise<void> => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, ms);
      return promise;
    };

    // Driver reports starting → relaxed window (weight-loading phase).
    await ctx.service.onDriverEvent({ type: "setup-event", setupId: feedSetup.id, runId: null, state: "starting", exitCode: null, pid: 5, pgid: 5, error: null }, ids.head);
    expect((await ctx.service.get(feedSetup.id))!.status).toBe("starting");

    // Dense burst while starting: 6 distinct lines at ~115 ms spacing — far
    // above the old 1 fps cap (which would have emitted 1).
    for (let i = 1; i <= 6; i++) {
      await log(i, `loading weights shard ${i}/6`);
      await pause(115);
    }
    expect(setupLogFrames().length).toBeGreaterThanOrEqual(5);
    // Identical consecutive line is still deduped at the fast rate.
    await log(7, "loading weights shard 6/6");
    expect(setupLogFrames().length).toBeGreaterThanOrEqual(5);
    const fastCount = setupLogFrames().length;

    // Probe confirms healthy → running → the 1 fps cap resumes.
    rings.pushLlm(ids.head, {
      serverTimeMs: Date.now(),
      ports: [makeLlmPort({ port: 9148, host: "127.0.0.1", detected: true, model: "feed-fast-model" })],
    });
    await ctx.service.onDriverEvent({ type: "setup-event", setupId: feedSetup.id, runId: null, state: "running", exitCode: null, pid: 5, pgid: 5, error: null }, ids.head);
    await ctx.service.tick();
    expect((await ctx.service.get(feedSetup.id))!.status).toBe("running");

    await pause(1100); // clear the relaxed-window residue so the first line always emits
    await log(8, "AVG decode 37.9 tok/s");
    await log(9, "KV cache 62%"); // distinct but <1 s after the last emit → capped
    expect(setupLogFrames().length).toBe(fastCount + 1);
    await pause(1100);
    await log(10, "AVG prefill 812 tok/s"); // next window → emitted
    expect(setupLogFrames().length).toBe(fastCount + 2);
    sendSpy.mockRestore();
  });

  // IRI-050: fresh nodes for role-derivation tests — direct insert like the
  // spark4 case above; registered in extraOwned so getNodes surfaces them.
  async function makeRoleNode(name: string, role: "head" | "worker" | "standalone"): Promise<string> {
    const id = randomUUID();
    await h.db.insert(nodes).values({
      id,
      name: `${name}-${Math.random().toString(36).slice(2, 8)}`,
      kind: "spark",
      role,
      host: `${name}.test`,
      agentTokenHash: "x",
      agentTokenEnc: "x",
    });
    extraOwned.push(id);
    return id;
  }

  const roleOf = async (id: string): Promise<string> => {
    const [row] = await h.sql<{ role: string }[]>`select role from nodes where id = ${id}`;
    return row!.role;
  };

  const scripts = {
    scriptStart: "/s/start.sh",
    scriptStop: "/s/stop.sh",
    env: { modelName: false, port: false, extraArgs: "", modelPath: false, custom: {} },
  } as const;

  it("derives roles on create — head → head, workers → worker (IRI-050)", async () => {
    const head = await makeRoleNode("ir-head", "standalone");
    const stale = await makeRoleNode("ir-stale", "worker"); // stale manual role is corrected too
    const setup = await ctx.service.create({
      name: "roles-create",
      kind: "cluster",
      model: "Roles-Create-Model",
      port: 9130,
      headNodeId: head,
      nodes: [{ nodeId: stale, role: "worker" }],
      ...scripts,
    });
    expect(await roleOf(head)).toBe("head");
    expect(await roleOf(stale)).toBe("worker");
    // Write-only diff: `stale` already had role "worker", so no redundant
    // write or config-update push happens for it — only the changed head is
    // refreshed.
    expect(ctx.refreshed).not.toContain(stale);
    expect(ctx.refreshed).toContain(head);
    await ctx.service.remove(setup.id);
  });

  it("patch flips worker roles both ways (IRI-050)", async () => {
    const head = await makeRoleNode("ir-p-head", "standalone");
    const w1 = await makeRoleNode("ir-p-w1", "standalone");
    const w2 = await makeRoleNode("ir-p-w2", "standalone");
    const setup = await ctx.service.create({
      name: "roles-patch",
      kind: "cluster",
      model: "Roles-Patch-Model",
      port: 9131,
      headNodeId: head,
      nodes: [{ nodeId: w1, role: "worker" }],
      ...scripts,
    });
    await ctx.service.patch(setup.id, { nodes: [{ nodeId: w1, role: "worker" }, { nodeId: w2, role: "worker" }] });
    expect(await roleOf(w2)).toBe("worker");
    await ctx.service.patch(setup.id, { nodes: [{ nodeId: w1, role: "worker" }] });
    expect(await roleOf(w2)).toBe("standalone");
    expect(ctx.refreshed).toContain(w2);
    await ctx.service.remove(setup.id);
  });

  it("remove returns members to standalone unless another setup claims them (IRI-050)", async () => {
    const h1 = await makeRoleNode("ir-m-h1", "standalone");
    const both = await makeRoleNode("ir-m-both", "standalone");
    // `both` is worker of A and head of B — legal multi-membership.
    const a = await ctx.service.create({
      name: "roles-a",
      kind: "cluster",
      model: "Roles-A-Model",
      port: 9132,
      headNodeId: h1,
      nodes: [{ nodeId: both, role: "worker" }],
      ...scripts,
    });
    const b = await ctx.service.create({
      name: "roles-b",
      kind: "single",
      model: "Roles-B-Model",
      port: 9133,
      headNodeId: both,
      nodes: [],
      ...scripts,
    });
    expect(await roleOf(both)).toBe("head"); // head over worker precedence
    await ctx.service.remove(a.id);
    expect(await roleOf(both)).toBe("head"); // still claimed by B
    expect(await roleOf(h1)).toBe("standalone"); // freed by A's removal
    await ctx.service.remove(b.id);
    expect(await roleOf(both)).toBe("standalone");
  });

  it("manual role override survives unrelated setup ops (IRI-050)", async () => {
    const override = await makeRoleNode("ir-override", "head"); // manual head of a non-setup engine
    const head = await makeRoleNode("ir-o-head", "standalone");
    const setup = await ctx.service.create({
      name: "roles-override",
      kind: "single",
      model: "Roles-Override-Model",
      port: 9134,
      headNodeId: head,
      nodes: [],
      ...scripts,
    });
    expect(await roleOf(override)).toBe("head"); // unrelated op leaves the manual role alone
    await ctx.service.patch(setup.id, { nodes: [{ nodeId: override, role: "worker" }] });
    expect(await roleOf(override)).toBe("worker"); // override ends when ITS membership changes
    await ctx.service.remove(setup.id);
  });

  it("node delete strips dangling worker ids and cascades headed setups (IR-138)", async () => {
    const store = createNodeStore(h.db, "a".repeat(64));
    const head = await makeRoleNode("ir-d-head", "standalone");
    const w1 = await makeRoleNode("ir-d-w1", "standalone");
    const s1 = await ctx.service.create({
      name: "roles-del",
      kind: "cluster",
      model: "Roles-Del-Model",
      port: 9135,
      headNodeId: head,
      nodes: [{ nodeId: w1, role: "worker" }],
      ...scripts,
    });
    const h2 = await makeRoleNode("ir-d-h2", "standalone");
    const s2 = await ctx.service.create({
      name: "roles-del-cascade",
      kind: "single",
      model: "Roles-Del-Cascade-Model",
      port: 9136,
      headNodeId: h2,
      nodes: [],
      ...scripts,
    });

    // Delete a worker of s1: no dangling id survives in the jsonb, and the
    // row still parses through setupNodeSchema (service round-trip).
    await store.remove(w1);
    const [row] = await h.sql<{ nodes: Array<{ nodeId: string }> }[]>`select nodes from setups where id = ${s1.id}`;
    expect(row!.nodes.map((n) => n.nodeId)).not.toContain(w1);
    expect((await ctx.service.get(s1.id))!.nodes).toEqual([]);

    // Delete the head of s2: the FK cascade removes the setup row.
    await store.remove(h2);
    expect(await ctx.service.get(s2.id)).toBeNull();

    // Belt and braces: a dangling id re-injected into jsonb is ignored by
    // derivation — no role write is attempted for the deleted row.
    await h.sql`update setups set nodes = ${JSON.stringify([{ nodeId: w1, role: "worker" }])}::jsonb where id = ${s1.id}`;
    const refreshedBefore = ctx.refreshed.length;
    await ctx.service.patch(s1.id, { nodes: [] });
    expect(ctx.refreshed.slice(refreshedBefore)).not.toContain(w1);
    expect((await ctx.service.get(s1.id))!.nodes).toEqual([]);

    await ctx.service.remove(s1.id); // s1 is now empty — its head re-derives too
    expect(await roleOf(head)).toBe("standalone");
  });
});
