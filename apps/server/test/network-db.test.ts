import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { createDbHandle, networkTests, nodeInventory, nodeModels, nodes, settings, type Db, type DbHandle } from "@irori/db";
import { createNetworkSettingsService, NETWORK_SETTINGS_KEY } from "../src/network-settings.js";
import { createNetworkTestStore, KEEP_PER_LINK } from "../src/network-tests.js";
import { nodeInventorySchema } from "@irori/core";
import { createJobsService, JobDispatchError } from "../src/jobs-service.js";
import { createLinkHistoryStore } from "../src/network-history.js";
import { jobs } from "@irori/db";

/**
 * ADR-0021 against a REAL Postgres (IRORI_TEST_DATABASE_URL): migration 0030
 * applies, the link-test store persists/updates/prunes, crash leftovers are
 * settled, and the network settings row round-trips with validation.
 */
const url = process.env.IRORI_TEST_DATABASE_URL;
const d = url ? describe : describe.skip;

d("network tables (db integration)", () => {
  let handle: DbHandle;
  let db: Db;
  const a = randomUUID();
  const b = randomUUID();
  const linkId = [a, b].sort().join("|");

  beforeAll(async () => {
    handle = createDbHandle(url!);
    await handle.migrate();
    db = handle.db;
    for (const id of [a, b]) {
      await db.insert(nodes).values({ id, name: `net-${id.slice(0, 8)}`, kind: "spark", role: "standalone", host: "localhost", agentTokenHash: `x-${id}`, agentTokenEnc: "x" });
    }
  });

  afterAll(async () => {
    await db.delete(nodes).where(inArray(nodes.id, [a, b]));
    await db.delete(settings).where(eq(settings.key, NETWORK_SETTINGS_KEY));
    await handle.close();
  });

  const row = () => ({
    linkId,
    aNodeId: a,
    bNodeId: b,
    aIface: "enp1s0f0np0",
    bIface: "enp1s0f1np1",
    aIp: "10.100.112.2",
    bIp: "10.100.112.1",
    tool: "iperf3" as const,
    status: "running" as const,
    stage: "ensure",
    override: false,
    forwardGbps: null,
    reverseGbps: null,
    retransmits: null,
    rttP50Ms: null,
    rttP99Ms: null,
    lossPct: null,
    durationS: 10,
    streams: 4,
    error: null,
  });

  it("inserts, updates and lists a test", async () => {
    const store = createNetworkTestStore(db);
    const t = await store.insert(row());
    expect(t).toMatchObject({ linkId, status: "running", stage: "ensure", finishedAt: null });
    const done = await store.update(t.id, { status: "succeeded", stage: null, forwardGbps: 94.2, reverseGbps: 93.7, rttP50Ms: 0.031, finishedAt: new Date().toISOString(), result: { ok: true } });
    expect(done).toMatchObject({ status: "succeeded", forwardGbps: expect.closeTo(94.2, 3), finishedAt: expect.any(String) });
    expect((await store.list(10)).some((x) => x.id === t.id)).toBe(true);
  });

  it("keeps only the newest rows per link", async () => {
    const store = createNetworkTestStore(db);
    for (let i = 0; i < KEEP_PER_LINK + 3; i++) await store.insert({ ...row(), status: "succeeded" as never });
    const count = (await db.select({ id: networkTests.id }).from(networkTests).where(eq(networkTests.linkId, linkId))).length;
    expect(count).toBe(KEEP_PER_LINK);
  });

  it("settles rows a restart left running", async () => {
    const store = createNetworkTestStore(db);
    const t = await store.insert(row());
    expect(await store.failRunning("the hub restarted during the test")).toBeGreaterThanOrEqual(1);
    const [fresh] = await db.select().from(networkTests).where(eq(networkTests.id, t.id));
    expect(fresh).toMatchObject({ status: "failed", error: "the hub restarted during the test" });
  });

  it("cascades with the node", async () => {
    const c = randomUUID();
    await db.insert(nodes).values({ id: c, name: `net-${c.slice(0, 8)}`, kind: "spark", role: "standalone", host: "localhost", agentTokenHash: `x-${c}`, agentTokenEnc: "x" });
    const store = createNetworkTestStore(db);
    const t = await store.insert({ ...row(), bNodeId: c, linkId: [a, c].sort().join("|") });
    await db.delete(nodes).where(eq(nodes.id, c));
    expect(await db.select().from(networkTests).where(eq(networkTests.id, t.id))).toEqual([]);
  });

  it("IRI-167: a push job is created with the rewritten fabric hosts", async () => {
    const sent: unknown[] = [];
    const svc = createJobsService(db, (_n, msg) => (sent.push(msg), true), undefined, undefined, undefined, undefined, async (_src, params) => ({
      ...params,
      hosts: ["10.100.112.1", "10.100.113.1"],
    }));
    const row = await svc.create(a, "push", { name: "m", hosts: ["dgx2.lan"], jobs: 4 });
    expect(row.params).toMatchObject({ hosts: ["10.100.112.1", "10.100.113.1"], jobs: 4 });
    expect(sent[0]).toMatchObject({ type: "job", kind: "push", params: { hosts: ["10.100.112.1", "10.100.113.1"] } });
    await db.delete(jobs).where(eq(jobs.id, row.id));
  });

  it("IRI-177: a push the fabric rule refuses creates no job and frames no agent", async () => {
    const sent: unknown[] = [];
    const svc = createJobsService(db, (_n, msg) => (sent.push(msg), true), undefined, undefined, undefined, undefined, async () => {
      throw new JobDispatchError("push refused: no up fabric link");
    });
    await expect(svc.create(a, "push", { name: "m", hosts: ["dgx3.lan"] })).rejects.toThrow(/no up fabric link/);
    expect(sent).toEqual([]);
    expect(await db.select({ id: jobs.id }).from(jobs).where(eq(jobs.nodeId, a))).toEqual([]);
  });

  it("IRI-179: a push runs with a validated stream count, 8 when none is given", async () => {
    const sent: Array<{ params: { jobs: number } }> = [];
    const svc = createJobsService(db, (_n, msg) => (sent.push(msg as never), true));
    const row = await svc.create(a, "push", { name: "m", hosts: ["dgx2.lan"] });
    expect((row.params as { jobs: number }).jobs).toBe(8);
    expect(sent[0]!.params.jobs).toBe(8);
    await db.delete(jobs).where(eq(jobs.id, row.id));
    const chosen = await svc.create(a, "push", { name: "m", hosts: ["dgx2.lan"], jobs: 16 });
    expect((chosen.params as { jobs: number }).jobs).toBe(16);
    await db.delete(jobs).where(eq(jobs.id, chosen.id));
    for (const bad of [0, 17, 2.5, "8", -1]) {
      await expect(svc.create(a, "push", { name: "m", hosts: ["dgx2.lan"], jobs: bad })).rejects.toThrow(/whole number from 1 to 16/);
    }
    expect(await db.select({ id: jobs.id }).from(jobs).where(eq(jobs.nodeId, a))).toEqual([]);
  });

  it("IRI-182: a succeeded push marks its destination as holding the model", async () => {
    // The hub records the destination node ids at dispatch (rewritePushHosts).
    const dest: { ids: unknown } = { ids: [b] };
    const svc = createJobsService(db, () => true, undefined, undefined, undefined, undefined, async (_src, params) => ({ ...params, _destNodeIds: dest.ids }));
    const holders = async (model: string) => (await svc.presentNodesFor(model)).sort();
    const report = { generatedAtMs: 1, store: null, local: [] };
    const cleanup = async () => {
      await db.delete(nodeModels).where(inArray(nodeModels.nodeId, [a, b]));
      await db.delete(nodeInventory).where(inArray(nodeInventory.nodeId, [a, b]));
      await db.delete(jobs).where(inArray(jobs.nodeId, [a, b]));
    };
    await cleanup();
    try {
      await db.insert(nodeInventory).values([{ nodeId: a, report }, { nodeId: b, report }]);
      const ok = await svc.create(a, "push", { name: "iri182-model", hosts: ["op@10.100.112.1", "op@10.100.113.1"], _destNodeIds: ["caller-supplied"] });
      expect((ok.params as { _destNodeIds: string[] })._destNodeIds).toEqual([b]);
      await svc.onDone(a, ok.id, "succeeded", 0);
      expect(await holders("iri182-model")).toEqual([a, b].sort());
      // Both reports are dropped: the next read rebuilds them.
      expect(await db.select().from(nodeInventory).where(inArray(nodeInventory.nodeId, [a, b]))).toHaveLength(0);

      // Failed and cancelled pushes record nothing for the destination.
      await db.insert(nodeInventory).values({ nodeId: b, report });
      for (const status of ["failed", "canceled"] as const) {
        const job = await svc.create(a, "push", { name: `iri182-${status}`, hosts: ["op@10.100.112.1"] });
        await svc.onDone(a, job.id, status, status === "failed" ? 1 : null);
        expect(await holders(`iri182-${status}`)).toEqual([]);
      }
      expect(await db.select().from(nodeInventory).where(eq(nodeInventory.nodeId, b))).toHaveLength(1);

      // Ids that are not node ids, a node that does not exist, and the
      // source itself are ignored; the settle still succeeds.
      dest.ids = ["not-a-uuid", 7, null, randomUUID(), a];
      const odd = await svc.create(a, "push", { name: "iri182-odd", hosts: ["op@10.100.112.1"] });
      await svc.onDone(a, odd.id, "succeeded", 0);
      expect(await holders("iri182-odd")).toEqual([a]);
      expect((await svc.get(odd.id))?.status).toBe("succeeded");
      expect(await db.select().from(nodeInventory).where(eq(nodeInventory.nodeId, b))).toHaveLength(1);
      dest.ids = "nonsense";
      const none = await svc.create(a, "push", { name: "iri182-none", hosts: ["op@10.100.112.1"] });
      await svc.onDone(a, none.id, "succeeded", 0);
      expect(await holders("iri182-none")).toEqual([a]);
    } finally {
      await cleanup();
    }
  });

  it("IRI-182: an inventory read that started before the push landed does not erase the record", async () => {
    const svc = createJobsService(db, () => true, undefined, undefined, undefined, undefined, async (_src, params) => ({ ...params, _destNodeIds: [b] }));
    const holders = async (model: string) => (await svc.presentNodesFor(model)).sort();
    const cleanup = async () => {
      await db.delete(nodeModels).where(inArray(nodeModels.nodeId, [a, b]));
      await db.delete(nodeInventory).where(inArray(nodeInventory.nodeId, [a, b]));
      await db.delete(jobs).where(inArray(jobs.nodeId, [a, b]));
    };
    // A complete report that does not list the pushed model: what a scan
    // taken before the push published would say.
    const stale = JSON.stringify({ generatedAtMs: 1, store: null, local: [{ user: "op", home: "/home/op", cacheDir: "/c", modelctlVersion: "0.26.0", models: [], orphans: [], error: null }] });
    expect(nodeInventorySchema.safeParse(JSON.parse(stale)).success).toBe(true);
    const settleInventoryOn = async (jobId: string) => {
      await svc.onOutput(b, jobId, 0, stale);
      await svc.onDone(b, jobId, "succeeded", 0);
    };
    await cleanup();
    try {
      // The inventory job on the destination starts first…
      const scan = await svc.create(b, "models-inventory", {});
      await new Promise((r) => setTimeout(r, 15));
      // …the push from the other node settles while it runs…
      const push = await svc.create(a, "push", { name: "iri182-race", hosts: ["op@10.100.112.1"] });
      await svc.onDone(a, push.id, "succeeded", 0);
      expect(await holders("iri182-race")).toEqual([a, b].sort());
      // …then the older scan settles. It must not undo the push.
      await settleInventoryOn(scan.id);
      expect(await holders("iri182-race")).toEqual([a, b].sort());
      expect(await db.select().from(nodeInventory).where(eq(nodeInventory.nodeId, b))).toHaveLength(0);

      // A read that starts AFTER the push is ground truth again.
      await new Promise((r) => setTimeout(r, 15));
      const fresh = await svc.create(b, "models-inventory", {});
      await settleInventoryOn(fresh.id);
      expect(await holders("iri182-race")).toEqual([a]);
      expect(await db.select().from(nodeInventory).where(eq(nodeInventory.nodeId, b))).toHaveLength(1);
    } finally {
      await cleanup();
    }
  });

  it("IRI-168: writes, upserts, bins and prunes link minute rows", async () => {
    const store = createLinkHistoryStore(db);
    const row = (iso: string, tx: number) => ({
      linkId, aNodeId: a, bNodeId: b, bucketStart: new Date(iso),
      txBpsAvg: tx, rxBpsAvg: tx / 2, txBpsMax: tx * 2, rxBpsMax: tx, rttMsAvg: 0.03, lossPctAvg: 0, samples: 6,
    });
    await store.write([row("2026-11-27T12:00:00Z", 100), row("2026-11-27T12:01:00Z", 300), row("2026-11-27T12:05:00Z", 500)]);
    await store.write([row("2026-11-27T12:00:00Z", 200)]); // upsert, not a duplicate
    const perMinute = await store.query(linkId, new Date("2026-11-27T11:00:00Z"), 60);
    expect(perMinute.map((p) => [p.t, p.txBps])).toEqual([
      ["2026-11-27T12:00:00.000Z", 200],
      ["2026-11-27T12:01:00.000Z", 300],
      ["2026-11-27T12:05:00.000Z", 500],
    ]);
    const fiveMin = await store.query(linkId, new Date("2026-11-27T11:00:00Z"), 300);
    expect(fiveMin.map((p) => [p.t, p.txBps, p.txMaxBps])).toEqual([
      ["2026-11-27T12:00:00.000Z", 250, 600],
      ["2026-11-27T12:05:00.000Z", 500, 1000],
    ]);
    expect(await store.prune(new Date("2026-11-27T12:02:00Z"))).toBe(2);
    expect(await store.query(linkId, new Date("2026-11-27T11:00:00Z"), 60)).toHaveLength(1);
  });

  it("round-trips the network settings row and ignores invalid stored values", async () => {
    const svc = createNetworkSettingsService(db);
    await db.delete(settings).where(eq(settings.key, NETWORK_SETTINGS_KEY));
    expect(await svc.get()).toEqual({ testsEnabled: true, liveEnabled: true, probeIntervalS: 10, pushTransport: "ssh" });
    expect(await svc.set({ probeIntervalS: 30, liveEnabled: false })).toEqual({ testsEnabled: true, liveEnabled: false, probeIntervalS: 30, pushTransport: "ssh" });
    expect(await createNetworkSettingsService(db).get()).toEqual({ testsEnabled: true, liveEnabled: false, probeIntervalS: 30, pushTransport: "ssh" });
    await db.update(settings).set({ value: { probeIntervalS: -5, testsEnabled: "yes" } }).where(eq(settings.key, NETWORK_SETTINGS_KEY));
    expect(await svc.get()).toEqual({ testsEnabled: true, liveEnabled: true, probeIntervalS: 10, pushTransport: "ssh" });
    await expect(svc.set({ probeIntervalS: 99_999 })).rejects.toThrow();
    // IRI-181: the push transport is opt-in, validated, and survives a row
    // written before the field existed.
    expect((await svc.set({ pushTransport: "rsyncd" })).pushTransport).toBe("rsyncd");
    await expect(svc.set({ pushTransport: "ftp" as never })).rejects.toThrow();
    await db.update(settings).set({ value: { testsEnabled: true, liveEnabled: true, probeIntervalS: 10 } }).where(eq(settings.key, NETWORK_SETTINGS_KEY));
    expect((await svc.get()).pushTransport).toBe("ssh");
  });
});
