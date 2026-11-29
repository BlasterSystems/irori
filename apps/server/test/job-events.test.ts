import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDbHandle, jobOutput, jobs, modelMeta, nodeInventory, nodeModels, nodes, type Db, type DbHandle } from "@irori/db";
import { createJobsService, type JobSettledEvent, type JobsService } from "../src/jobs-service.js";

/**
 * IRI-013 integration: every terminal job transition emits exactly one
 * JobSettledEvent. Requires a REAL Postgres (ADR-0002) — same convention as
 * m7.test.ts: IRORI_TEST_DATABASE_URL at a DISPOSABLE database.
 */
const url = process.env.IRORI_TEST_DATABASE_URL;
const d = url ? describe : describe.skip;

d("job settle events (db integration)", () => {
  let handle: DbHandle;
  let db: Db;
  let nodeId: string;
  let service: JobsService;
  let settled: JobSettledEvent[];

  beforeAll(async () => {
    handle = createDbHandle(url!);
    await handle.migrate();
    db = handle.db;
    nodeId = randomUUID();
    await db.insert(nodes).values({
      id: nodeId,
      name: `jobevt-${nodeId.slice(0, 8)}`,
      // The store node: these tests settle store-mutating jobs, which only
      // the NAS-kind node may run unconditionally (IRI-174).
      kind: "nas",
      role: "standalone",
      host: "localhost",
      agentTokenHash: "x",
      agentTokenEnc: "x",
    });
    settled = [];
    service = createJobsService(db, () => true, (e) => settled.push(e));
  });

  afterAll(async () => {
    await db.delete(jobs).where(eq(jobs.nodeId, nodeId));
    await db.delete(nodes).where(eq(nodes.id, nodeId));
    await handle.close();
  });

  it("remembers the node's store view across the inventory reset, until a fresh report (IRI-173)", async () => {
    const svc = createJobsService(db, () => true);
    const store = { root: "/mnt/nas", source: "catalog" as const, warning: null, models: [], leftovers: [], unlinkedActive: ["hidden-model"] };
    await db.insert(nodeInventory).values({ nodeId, report: { generatedAtMs: 1, store, local: [] } });
    expect(svc.lastStoreView(nodeId)).toBeNull();
    // A settled transfer drops the report, but the mount has not changed.
    const sync = await svc.create(nodeId, "sync-local", { name: "hidden-model" });
    await svc.onDone(nodeId, sync.id, "failed", 1);
    expect(await db.select().from(nodeInventory).where(eq(nodeInventory.nodeId, nodeId))).toHaveLength(0);
    expect(svc.lastStoreView(nodeId)?.unlinkedActive).toEqual(["hidden-model"]);
    // The next report replaces the memory (here: the mount was fixed).
    const inv = await svc.create(nodeId, "models-inventory", {});
    await svc.onOutput(nodeId, inv.id, 0, JSON.stringify({ generatedAtMs: 2, store: { ...store, unlinkedActive: [] }, local: [] }));
    await svc.onDone(nodeId, inv.id, "succeeded", 0);
    expect(svc.lastStoreView(nodeId)).toBeNull();
    await db.delete(nodeInventory).where(eq(nodeInventory.nodeId, nodeId));
  });

  it("refuses store writes on a node that only mounts the store unless its view is write-safe (IRI-174)", async () => {
    const svc = createJobsService(db, () => true);
    await db.update(nodes).set({ kind: "spark", nasRoot: "/mnt/nas" }).where(eq(nodes.id, nodeId));
    const view = (unlinkedActive: string[]) => ({
      root: "/mnt/nas",
      source: "catalog" as const,
      warning: null,
      models: [{ name: "m", repository: "org/m", runtime: "vllm", bytes: 1 }],
      leftovers: [],
      unlinkedActive,
    });
    try {
      // No report: unknown is not safe for writes.
      await expect(svc.create(nodeId, "download-queue", { downloads: [] })).rejects.toThrow(/only mounts the store.*download-queue refused/);
      // The mount hides the store's links.
      await db.insert(nodeInventory).values({ nodeId, report: { generatedAtMs: 1, store: view(["m"]), local: [] } });
      await expect(svc.create(nodeId, "nas-delete-apply", { name: "m" })).rejects.toThrow(/not safe to write through/);
      expect((await svc.pickStoreWriter(new Set([nodeId]))).nodeId).not.toBe(nodeId);
      // Every armed store mutation is covered, whatever its kind.
      for (const [kind, params] of [
        ["quarantine-prune", { names: ["m"], confirm: "prune" }],
        ["prune-cleanup-quarantine", { confirm: "prune" }],
        ["sync-cards", {}],
        ["hygiene-clean", { categories: ["modelctl-staging"], dryRun: false }],
        ["download", { name: "org/m" }],
      ] as Array<[string, Record<string, unknown>]>) {
        await expect(svc.create(nodeId, kind, params), kind).rejects.toThrow(/refused/);
      }
      // A hygiene clean that stays off the store still runs.
      const clean = await svc.create(nodeId, "hygiene-clean", { categories: ["docker-build-cache"], dryRun: true });
      await svc.onDone(nodeId, clean.id, "failed", 1);
      // Reads and cache-side jobs are untouched.
      const sync = await svc.create(nodeId, "sync-local", { name: "m" });
      await svc.onDone(nodeId, sync.id, "failed", 1);
      // The settle dropped the report; the remembered view still says no.
      await expect(svc.create(nodeId, "gc-objects", { targets: ["a/b/c--d"] })).rejects.toThrow(/refused/);
      // A clean view that is too old to be evidence still says no.
      await db.insert(nodeInventory).values({ nodeId, report: { generatedAtMs: 2, store: view([]), local: [] }, updatedAt: new Date(Date.now() - 27 * 3_600_000) });
      await expect(svc.create(nodeId, "catalog-refresh", {})).rejects.toThrow(/refused/);
      // A fresh clean view makes the node an acceptable fallback writer.
      await db.update(nodeInventory).set({ updatedAt: new Date() }).where(eq(nodeInventory.nodeId, nodeId));
      const ok = await svc.create(nodeId, "catalog-refresh", {});
      await svc.onDone(nodeId, ok.id, "succeeded", 0);
    } finally {
      await db.delete(nodeInventory).where(eq(nodeInventory.nodeId, nodeId));
      await db.update(nodes).set({ kind: "nas", nasRoot: null }).where(eq(nodes.id, nodeId));
    }
  });

  it("tells the agent a hidden link is fine only for a node that reports modelctl 0.25.1+ (IRI-175)", async () => {
    const svc = createJobsService(db, () => true);
    const report = (version: string | null) => ({
      generatedAtMs: 1,
      store: null,
      local: [{ user: "operator", home: "/home/operator", cacheDir: "/home/operator/.cache/huggingface/hub", modelctlVersion: version, error: null, models: [] }],
    });
    const paramsOf = async (params: Record<string, unknown>): Promise<unknown> => {
      const job = await svc.create(nodeId, "sync-local", params);
      await svc.onDone(nodeId, job.id, "failed", 1);
      return job.params;
    };
    await db.update(nodes).set({ cacheUser: "operator" }).where(eq(nodes.id, nodeId));
    try {
      // Unknown version: no flag, and a caller cannot smuggle one in.
      expect(await paramsOf({ name: "m", linkOptional: true })).toEqual({ name: "m" });
      await db.insert(nodeInventory).values({ nodeId, report: report("0.25.0") });
      expect(await paramsOf({ name: "m" })).toEqual({ name: "m" });
      await db.insert(nodeInventory).values({ nodeId, report: report("0.25.1") });
      expect(await svc.syncModelctlVersion(nodeId, "operator")).toBe("0.25.1");
      expect(await paramsOf({ name: "m" })).toEqual({ name: "m", linkOptional: true });
      // The settle dropped the report; the remembered version still counts.
      expect(await db.select().from(nodeInventory).where(eq(nodeInventory.nodeId, nodeId))).toHaveLength(0);
      expect(await paramsOf({ name: "m" })).toEqual({ name: "m", linkOptional: true });
      // Another user's modelctl says nothing about this one.
      expect(await svc.syncModelctlVersion(nodeId, "someone-else")).toBeNull();
    } finally {
      await db.delete(nodeInventory).where(eq(nodeInventory.nodeId, nodeId));
      await db.update(nodes).set({ cacheUser: null }).where(eq(nodes.id, nodeId));
    }
  });

  it("names the blocking job when the node slot is taken (IR-134)", async () => {
    // Own service instance: this test's settle events must not pollute the
    // shared collector the event-shape tests assert on.
    const svc = createJobsService(db, () => true);
    const blocker = await svc.create(nodeId, "sync-local", { name: "GLM-5.3-EXL3-2.75bpw-TensorFold" });
    // A queued/running job on the node is the one-active-slot constraint.
    await expect(svc.create(nodeId, "push", { name: "other", hosts: ["a@b"] })).rejects.toThrow(
      /node already has an active job: sync-local GLM-5.3-EXL3-2\.75bpw-TensorFold/,
    );
    // A job whose params carry no name falls back to kind + id.
    await svc.onDone(nodeId, blocker.id, "succeeded", 0);
    const anonymous = await svc.create(nodeId, "models-inventory", {});
    let message = "";
    await svc.create(nodeId, "hygiene-audit", {}).catch((err: unknown) => {
      message = err instanceof Error ? err.message : String(err);
    });
    expect(message).toMatch(new RegExp(`node already has an active job: models-inventory \\(${anonymous.id}\\)`));
    await svc.onDone(nodeId, anonymous.id, "succeeded", 0);
  });

  it("emits exactly one event on done, none on a repeated done", async () => {
    const row = await service.create(nodeId, "sync-local", {});
    await service.onDone(nodeId, row.id, "succeeded", 0);
    expect(settled).toHaveLength(1);
    expect(settled[0]).toMatchObject({ nodeId, jobId: row.id, kind: "sync-local", status: "succeeded", exitCode: 0, params: {} });
    expect(settled[0]!.durationMs).not.toBeNull();
    await service.onDone(nodeId, row.id, "failed", 1);
    expect(settled).toHaveLength(1);
  });

  it("threads job params through settle events (IR-121)", async () => {
    const params = { name: "glm", hosts: ["operator@dgx3"], jobs: 4 };
    const row = await service.create(nodeId, "push", params);
    await service.onDone(nodeId, row.id, "succeeded", 0);
    const mine = settled.filter((s) => s.jobId === row.id);
    expect(mine).toHaveLength(1);
    expect(mine[0]!.params).toEqual(params);
  });

  it("emits canceled only once the agent confirms the kill (IR-131)", async () => {
    const row = await service.create(nodeId, "sync-local", {});
    const result = await service.cancel(row.id);
    expect(result).toEqual({ ok: true });
    // Verify-before-write: no settle event until the ack or job-done.
    expect(settled.filter((s) => s.jobId === row.id)).toHaveLength(0);
    await service.onCancelAck(nodeId, row.id);
    // Fixture-relative: earlier tests in this suite share the settled array.
    const mine = settled.filter((s) => s.jobId === row.id);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ jobId: row.id, kind: "sync-local", status: "canceled" });
  });

  it("emits failed when the reaper collects an offline node's job", async () => {
    const row = await service.create(nodeId, "sync-local", {});
    // The reaper is global across the shared disposable DB — foreign active
    // rows (crashed earlier runs) may be collected too. Assert on THIS row.
    const reaped = await service.reapOffline(new Set());
    expect(reaped).toContain(row.id);
    const mine = settled.filter((s) => s.jobId === row.id);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ jobId: row.id, kind: "sync-local", status: "failed" });
  });

  it("drops the model cache row when the last placement is deleted, keeps it otherwise (IRI-018)", async () => {
    const other = randomUUID();
    await db.insert(nodes).values({
      id: other,
      name: `jobevt-o-${other.slice(0, 8)}`,
      kind: "spark",
      role: "worker",
      host: "other",
      agentTokenHash: "x",
      agentTokenEnc: "x",
    });
    const gone = "jobevt-gone-model";
    const kept = "jobevt-kept-model";
    // Shared disposable DB: a previous aborted run may have left these rows.
    await db.delete(modelMeta).where(inArray(modelMeta.name, [gone, kept]));
    await db.delete(nodeModels).where(inArray(nodeModels.model, [gone, kept]));
    await db.insert(modelMeta).values([
      { name: gone, repository: "org/gone", runtime: "vllm", bytes: 1, meta: { source: "catalog" } },
      { name: kept, repository: "org/kept", runtime: "vllm", bytes: 1, meta: { source: "catalog" } },
    ]);
    await db.insert(nodeModels).values([
      { nodeId, model: gone },
      { nodeId, model: kept },
      { nodeId: other, model: kept },
    ]);
    // A succeeded nas-delete-apply removes this node's placement — and the
    // model cache row when it was the last placement (model_meta is
    // upsert-only, so without this the deleted model stays listed forever).
    const row = await service.create(nodeId, "nas-delete-apply", { name: gone });
    await service.onDone(nodeId, row.id, "succeeded", 0);
    expect(await db.select().from(modelMeta).where(eq(modelMeta.name, gone))).toHaveLength(0);
    expect(await db.select().from(nodeModels).where(eq(nodeModels.model, gone))).toHaveLength(0);

    // Another node still holding the model keeps its cache row.
    const row2 = await service.create(nodeId, "nas-delete-apply", { name: kept });
    await service.onDone(nodeId, row2.id, "succeeded", 0);
    expect(await db.select().from(modelMeta).where(eq(modelMeta.name, kept))).toHaveLength(1);

    await db.delete(modelMeta).where(inArray(modelMeta.name, [gone, kept]));
    await db.delete(nodeModels).where(inArray(nodeModels.model, [gone, kept]));
    await db.delete(nodes).where(eq(nodes.id, other));
  });

  it("prunes placements and cache rows per name on a succeeded batch (IR-209)", async () => {
    const other = randomUUID();
    await db.insert(nodes).values({
      id: other,
      name: `jobevt-b-${other.slice(0, 8)}`,
      kind: "spark",
      role: "worker",
      host: "other",
      agentTokenHash: "x",
      agentTokenEnc: "x",
    });
    const gone1 = "jobevt-batch-gone-1";
    const gone2 = "jobevt-batch-gone-2";
    const kept = "jobevt-batch-kept";
    // Shared disposable DB: a previous aborted run may have left these rows.
    await db.delete(modelMeta).where(inArray(modelMeta.name, [gone1, gone2, kept]));
    await db.delete(nodeModels).where(inArray(nodeModels.model, [gone1, gone2, kept]));
    await db.insert(modelMeta).values([
      { name: gone1, repository: "org/gone1", runtime: "vllm", bytes: 1, meta: { source: "catalog" } },
      { name: gone2, repository: "org/gone2", runtime: "vllm", bytes: 1, meta: { source: "catalog" } },
      { name: kept, repository: "org/kept", runtime: "vllm", bytes: 1, meta: { source: "catalog" } },
    ]);
    await db.insert(nodeModels).values([
      { nodeId, model: gone1 },
      { nodeId, model: gone2 },
      { nodeId, model: kept },
      { nodeId: other, model: kept },
    ]);

    const row = await service.create(nodeId, "nas-delete-batch", { names: [gone1, gone2, kept] });
    await service.onDone(nodeId, row.id, "succeeded", 0);

    // Every listed name loses this node's placement; another node's placement survives.
    expect(await db.select().from(nodeModels).where(inArray(nodeModels.model, [gone1, gone2]))).toHaveLength(0);
    const mine = await db.select().from(nodeModels).where(eq(nodeModels.model, kept));
    expect(mine.map((r) => [r.nodeId, r.model])).toEqual([[other, kept]]);
    // Cache rows for names no node holds are pruned; a held name survives.
    expect(await db.select().from(modelMeta).where(inArray(modelMeta.name, [gone1, gone2]))).toHaveLength(0);
    expect(await db.select().from(modelMeta).where(eq(modelMeta.name, kept))).toHaveLength(1);

    await db.delete(modelMeta).where(inArray(modelMeta.name, [gone1, gone2, kept]));
    await db.delete(nodeModels).where(inArray(nodeModels.model, [gone1, gone2, kept]));
    await db.delete(nodes).where(eq(nodes.id, other));
  });

  it("register-local upserts the node-model row and drops the cached inventory (IR-104)", async () => {
    const name = "jobevt-reg-model";
    await db.delete(nodeModels).where(eq(nodeModels.model, name));
    await db.delete(nodeInventory).where(eq(nodeInventory.nodeId, nodeId));
    await db.insert(nodeInventory).values({ nodeId, report: { generatedAtMs: 1, store: null, local: [] } });

    const row = await service.create(nodeId, "register-local", { name, user: "operator" });
    await service.onDone(nodeId, row.id, "succeeded", 0);
    expect(await db.select().from(nodeModels).where(eq(nodeModels.model, name))).toHaveLength(1);
    expect(await db.select().from(nodeInventory).where(eq(nodeInventory.nodeId, nodeId))).toHaveLength(0);

    await db.delete(nodeModels).where(eq(nodeModels.model, name));
  });

  it("records no node-model row for a repository id; the store name is the model (IRI-183)", async () => {
    const repo = "jobevt-org/jobevt-repo";
    await db.delete(nodeModels).where(eq(nodeModels.model, repo));
    for (const kind of ["register-local", "sync-local"]) {
      await db.delete(nodeInventory).where(eq(nodeInventory.nodeId, nodeId));
      await db.insert(nodeInventory).values({ nodeId, report: { generatedAtMs: 1, store: null, local: [] } });
      const row = await service.create(nodeId, kind, { name: repo, user: "operator" });
      await service.onDone(nodeId, row.id, "succeeded", 0);
      expect(await db.select().from(nodeModels).where(eq(nodeModels.model, repo))).toHaveLength(0);
      // The settle still drops the report, so the next read records the real name.
      expect(await db.select().from(nodeInventory).where(eq(nodeInventory.nodeId, nodeId))).toHaveLength(0);
    }
  });

  it("reconciles node presence from an inventory settle and prunes only on a complete report (IR-140)", async () => {
    const names = { resident: "iri140-resident", ghost: "iri140-ghost", late: "iri140-late" };
    await db.delete(nodeModels).where(inArray(nodeModels.model, Object.values(names)));
    await db.delete(nodeInventory).where(eq(nodeInventory.nodeId, nodeId));
    // Pre-existing presence: the resident model plus a ghost a delete removed
    // outside a hub job (the false-negative the ticket reports).
    await db.insert(nodeModels).values([{ nodeId, model: names.resident }, { nodeId, model: names.ghost }]);

    const cache = (user: string, modelNames: string[], error: string | null = null) => ({
      user,
      home: `/home/${user}`,
      cacheDir: `/home/${user}/.cache/huggingface/hub`,
      modelctlVersion: "0.23.0",
      error,
      models: modelNames.map((name) => ({ name, repository: "org/" + name, runtime: "vllm", bytes: null })),
      orphans: [] as string[],
    });

    // Complete report (every cache read succeeded): upsert the late model,
    // keep the resident one, prune the ghost.
    const inv1 = await service.create(nodeId, "models-inventory", {});
    await db.insert(jobOutput).values({ jobId: inv1.id, seq: 1, line: JSON.stringify({ generatedAtMs: Date.now(), store: null, local: [cache("root", [names.resident, names.late]), cache("operator", [names.late])] }) });
    await service.onDone(nodeId, inv1.id, "succeeded", 0);
    const after1 = (await db.select({ model: nodeModels.model }).from(nodeModels).where(eq(nodeModels.nodeId, nodeId))).map((r) => r.model).sort();
    expect(after1).toEqual([names.late, names.resident]);

    // Partial report (one cache read failed → its models list is empty but
    // NOT authoritative): no prune — the surviving rows stay.
    const inv2 = await service.create(nodeId, "models-inventory", {});
    await db.insert(jobOutput).values({ jobId: inv2.id, seq: 1, line: JSON.stringify({ generatedAtMs: Date.now(), store: null, local: [cache("root", [names.resident, names.late]), cache("operator", [], "modelctl timed out")] }) });
    await service.onDone(nodeId, inv2.id, "succeeded", 0);
    const after2 = (await db.select({ model: nodeModels.model }).from(nodeModels).where(eq(nodeModels.nodeId, nodeId))).map((r) => r.model).sort();
    expect(after2).toEqual([names.late, names.resident]);

    // Complete report where every cache lists nothing: prune everything.
    const inv3 = await service.create(nodeId, "models-inventory", {});
    await db.insert(jobOutput).values({ jobId: inv3.id, seq: 1, line: JSON.stringify({ generatedAtMs: Date.now(), store: null, local: [cache("root", [])] }) });
    await service.onDone(nodeId, inv3.id, "succeeded", 0);
    expect(await db.select().from(nodeModels).where(eq(nodeModels.nodeId, nodeId))).toHaveLength(0);

    await db.delete(nodeModels).where(inArray(nodeModels.model, Object.values(names)));
    await db.delete(nodeInventory).where(eq(nodeInventory.nodeId, nodeId));
  });

  it("presentNodesFor unions the cached inventory report (IR-140 defense)", async () => {
    const name = "iri140-cached-only";
    await db.delete(nodeModels).where(eq(nodeModels.model, name));
    await db.delete(nodeInventory).where(eq(nodeInventory.nodeId, nodeId));
    expect(await service.presentNodesFor(name)).toEqual([]);

    // A report row without a node_models write still reports presence.
    await db.insert(nodeInventory).values({
      nodeId,
      report: {
        generatedAtMs: Date.now(),
        store: null,
        local: [{ user: "root", home: "/root", cacheDir: "/root/.cache/huggingface/hub", modelctlVersion: "0.23.0", error: null, models: [{ name, repository: "org/x", runtime: "vllm", bytes: null }], orphans: [] }],
      },
    });
    expect(await service.presentNodesFor(name)).toEqual([nodeId]);

    // Model-ops settle deletes the cached row — the union can no longer lie.
    const del = await service.create(nodeId, "delete-local", { name });
    await service.onDone(nodeId, del.id, "succeeded", 0);
    expect(await service.presentNodesFor(name)).toEqual([]);

    await db.delete(nodeInventory).where(eq(nodeInventory.nodeId, nodeId));
  });

  it("auto-provisions below-pin cache users after an inventory settle (IR-105)", async () => {
    const withPin = createJobsService(db, () => true, (e) => settled.push(e), undefined, async () => "0.23.0");
    const report = {
      generatedAtMs: Date.now(),
      store: null,
      local: [
        { user: "root", home: "/root", cacheDir: "/root/.cache/huggingface/hub", modelctlVersion: "0.23.0", error: null, models: [], orphans: [] },
        { user: "operator", home: "/home/operator", cacheDir: "/home/operator/.cache/huggingface/hub", modelctlVersion: "0.20.1", error: null, models: [], orphans: [] },
      ],
    };
    const inv = await withPin.create(nodeId, "models-inventory", {});
    await db.insert(jobOutput).values({ jobId: inv.id, seq: 1, line: JSON.stringify(report) });
    await withPin.onDone(nodeId, inv.id, "succeeded", 0);
    const rows = await db.select().from(jobs).where(eq(jobs.nodeId, nodeId));
    const active = (j: (typeof rows)[number]) => j.status === "queued" || j.status === "running";
    const installs = rows.filter((j) => j.kind === "modelctl-install" && active(j));
    // Only the below-pin user gets an install job; the satisfied one is skipped.
    expect(installs).toHaveLength(1);
    expect(installs[0]!.params).toEqual({ user: "operator" });
    // Free the one-active slot: the dispatched install stays running (the
    // fake agent never settles it).
    await withPin.onDone(nodeId, installs[0]!.id, "succeeded", 0);
  });

  it("auto-provisions a cache user whose modelctl is MISSING, not just below-pin (IR-247)", async () => {
    const withPin = createJobsService(db, () => true, (e) => settled.push(e), undefined, async () => "0.23.0");
    const report = {
      generatedAtMs: Date.now(),
      store: null,
      local: [
        { user: "root", home: "/root", cacheDir: "/root/.cache/huggingface/hub", modelctlVersion: "0.23.0", error: null, models: [], orphans: [] },
        { user: "operator", home: "/home/operator", cacheDir: "/home/operator/.cache/huggingface/hub", modelctlVersion: null, error: "modelctl is not installed for this user", models: [], orphans: [] },
      ],
    };
    const inv = await withPin.create(nodeId, "models-inventory", {});
    await db.insert(jobOutput).values({ jobId: inv.id, seq: 1, line: JSON.stringify(report) });
    await withPin.onDone(nodeId, inv.id, "succeeded", 0);
    const rows = await db.select().from(jobs).where(eq(jobs.nodeId, nodeId));
    const active = (j: (typeof rows)[number]) => j.status === "queued" || j.status === "running";
    const installs = rows.filter((j) => j.kind === "modelctl-install" && active(j));
    // The null-version (missing binary) user gets the install job; the
    // satisfied root is skipped.
    expect(installs).toHaveLength(1);
    expect(installs[0]!.params).toEqual({ user: "operator" });
    await withPin.onDone(nodeId, installs[0]!.id, "succeeded", 0);
  });

  it("does not auto-provision when the pin is unset (IR-105)", async () => {
    const withoutPin = createJobsService(db, () => true, (e) => settled.push(e));
    const report = {
      generatedAtMs: Date.now(),
      store: null,
      local: [
        { user: "operator", home: "/home/p", cacheDir: "/home/p/.cache/huggingface/hub", modelctlVersion: "0.20.1", error: null, models: [], orphans: [] },
      ],
    };
    const inv = await withoutPin.create(nodeId, "models-inventory", {});
    await db.insert(jobOutput).values({ jobId: inv.id, seq: 1, line: JSON.stringify(report) });
    await withoutPin.onDone(nodeId, inv.id, "succeeded", 0);
    const rows = await db.select().from(jobs).where(eq(jobs.nodeId, nodeId));
    expect(rows.filter((j) => j.kind === "modelctl-install" && (j.status === "queued" || j.status === "running"))).toHaveLength(0);
  });

  it("reports canceling on a second cancel and never goes terminal unconfirmed (IR-131)", async () => {
    const row = await service.create(nodeId, "sync-local", {});
    expect(await service.cancel(row.id)).toEqual({ ok: true });
    expect(await service.cancel(row.id)).toEqual({ ok: false, reason: "canceling" });
    const [r] = await db.select().from(jobs).where(eq(jobs.id, row.id));
    expect(r!.status).toBe("running");
    expect(r!.cancelRequestedAt).not.toBeNull();
    await service.onDone(nodeId, row.id, "canceled", null); // settle: shared DB hygiene
  });

  it("hello reconcile settles unreported rows but never agent-update rows (IR-131)", async () => {
    const orphan = await service.create(nodeId, "sync-local", {});
    await service.settleOrphansOnHello(nodeId, []); // fresh agent reports nothing running
    const [settled1] = await db.select().from(jobs).where(eq(jobs.id, orphan.id));
    expect(settled1!.status).toBe("failed");
    // ADR-0007: an agent-update row is owned by the hello version check, not
    // the orphan path — even though the update child is never reported.
    const update = await service.create(nodeId, "agent-update", { expectedVersion: "0.4.0" });
    await service.settleOrphansOnHello(nodeId, []);
    const [settled2] = await db.select().from(jobs).where(eq(jobs.id, update.id));
    expect(settled2!.status).toBe("running");
    // Hygiene settle: a non-null exit code is a real verdict, so onDone
    // settles it (a null-exit failed frame is deliberately ignored, IRI-124 —
    // leaving the row running would block the node's one-active-job slot for
    // later tests).
    await service.onDone(nodeId, update.id, "failed", 1);
  });

  it("reconciles model_meta from a complete catalog frame; scan and empty frames never prune", async () => {
    const resident = "jobevt-cat-resident";
    const ghost = "jobevt-cat-ghost";
    const scanOnly = "jobevt-cat-scanonly";
    await db.delete(modelMeta).where(inArray(modelMeta.name, [resident, ghost, scanOnly]));
    await db.insert(modelMeta).values([
      { name: resident, repository: `org/${resident}`, runtime: "vllm", bytes: 1, meta: { source: "catalog" } },
      { name: ghost, repository: `org/${ghost}`, runtime: "vllm", bytes: 1, meta: { source: "catalog" } },
      { name: scanOnly, repository: `org/${scanOnly}`, runtime: "vllm", bytes: 1, meta: { source: "scan" } },
    ]);
    const entry = (name: string) => ({ name, runtime: "vllm", repository: `org/${name}`, bytes: 1 });

    // scan frames are a best-effort active/ fallback: upsert, never prune.
    await service.onCatalog(nodeId, "scan", [entry(resident), entry(scanOnly)]);
    expect(await db.select().from(modelMeta).where(eq(modelMeta.name, ghost))).toHaveLength(1);

    // Empty catalog frames never prune (preserve_if_empty parity).
    await service.onCatalog(nodeId, "catalog", []);
    expect(await db.select().from(modelMeta).where(eq(modelMeta.name, ghost))).toHaveLength(1);

    // A complete catalog frame prunes exactly the rows the store lost — an
    // out-of-band modelctl delete heals on the next frame instead of listing
    // a deleted model forever.
    await service.onCatalog(nodeId, "catalog", [entry(resident)]);
    expect(await db.select().from(modelMeta).where(eq(modelMeta.name, ghost))).toHaveLength(0);
    expect(await db.select().from(modelMeta).where(eq(modelMeta.name, scanOnly))).toHaveLength(0);
    const [row] = await db.select().from(modelMeta).where(eq(modelMeta.name, resident));
    expect(row!.repository).toBe(`org/${resident}`);

    await db.delete(modelMeta).where(inArray(modelMeta.name, [resident, ghost, scanOnly]));
  });

  it("merges catalog-frame companions into model_meta.meta; a frame without the field preserves them (IRI-155)", async () => {
    const name = "jobevt-companions";
    await db.delete(modelMeta).where(eq(modelMeta.name, name));
    const base = { name, runtime: "llama.cpp", repository: `org/${name}`, bytes: 1 };
    const companions = {
      mmproj: { path: "mmproj-F16.gguf", bytes: 10 },
      draft: { path: "dspark-x-Q8_0.gguf", bytes: 5, specType: null },
    };
    const meta = async () => (await db.select().from(modelMeta).where(eq(modelMeta.name, name)))[0]!.meta as Record<string, unknown>;

    // insert with companions
    await service.onCatalog(nodeId, "scan", [{ ...base, companions }]);
    expect(await meta()).toEqual({ source: "scan", companions });

    // an old agent's frame (no field) keeps them and still updates the row
    await service.onCatalog(nodeId, "scan", [{ ...base, bytes: 2 }]);
    expect(await meta()).toEqual({ source: "scan", companions });
    expect((await db.select().from(modelMeta).where(eq(modelMeta.name, name)))[0]!.bytes).toBe(2);

    // an update replaces them without touching other meta keys
    const updated = { mmproj: null, draft: { path: "MTP/mtp-x.gguf", bytes: null, specType: "draft-mtp" } };
    await service.onCatalog(nodeId, "scan", [{ ...base, companions: updated }]);
    expect(await meta()).toEqual({ source: "scan", companions: updated });

    // unreadable replaces the stored value (owner decision)
    await service.onCatalog(nodeId, "scan", [{ ...base, companions: { unreadable: true } }]);
    expect(await meta()).toEqual({ source: "scan", companions: { unreadable: true } });

    // known-none overwrites to null
    await service.onCatalog(nodeId, "scan", [{ ...base, companions: null }]);
    expect(await meta()).toEqual({ source: "scan", companions: null });

    // an insert from an old agent stores no companions key at all
    await db.delete(modelMeta).where(eq(modelMeta.name, name));
    await service.onCatalog(nodeId, "scan", [base]);
    expect(await meta()).toEqual({ source: "scan" });
    await db.delete(modelMeta).where(eq(modelMeta.name, name));
  });

  it("asks for a catalog re-read on failed store-mutating settles too, but not on other kinds", async () => {
    const sent: Array<[string, unknown]> = [];
    const svc = createJobsService(db, (node, msg) => {
      sent.push([node, msg]);
      return true;
    });
    const del = await svc.create(nodeId, "nas-delete-apply", { name: "jobevt-cat-failed-del" });
    await svc.onDone(nodeId, del.id, "failed", 1);
    expect(sent).toContainEqual([nodeId, { type: "catalog-request" }]);

    sent.length = 0;
    const sync = await svc.create(nodeId, "sync-local", {});
    await svc.onDone(nodeId, sync.id, "failed", 1);
    expect(sent).not.toContainEqual([nodeId, { type: "catalog-request" }]);
    await svc.onDone(nodeId, sync.id, "succeeded", 0); // settle: shared DB hygiene

    // A failed batch may still have deleted some models; the settle keeps
    // placements (the per-model summary reports what happened) but the store
    // changed, so the catalog re-read fires either way (IR-209).
    const batchName = "jobevt-batch-failed";
    await db.delete(nodeModels).where(eq(nodeModels.model, batchName));
    await db.insert(nodeModels).values({ nodeId, model: batchName });
    const batch = await svc.create(nodeId, "nas-delete-batch", { names: [batchName] });
    await svc.onDone(nodeId, batch.id, "failed", 1);
    expect(sent).toContainEqual([nodeId, { type: "catalog-request" }]);
    expect(await db.select().from(nodeModels).where(eq(nodeModels.model, batchName))).toHaveLength(1);
    await db.delete(nodeModels).where(eq(nodeModels.model, batchName));
  });
});
