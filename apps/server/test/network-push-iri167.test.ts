import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { deriveTopology, fabricHostsFor, hardwareSnapshotSchema, nodeForFabricIp, type Topology } from "@irori/core";
import { applyPushTransport, nodeIdForHost, rewritePushHosts } from "../src/network-service.js";
import { createPushRemediation } from "../src/push-remediation.js";

/** IRI-167 (ADR-0021): pushes between directly cabled Sparks use the fabric. */

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(
  readFileSync(path.join(here, "..", "..", "..", "packages", "core", "test", "fixtures", "network-fleet-2026-11-27.json"), "utf8"),
) as { nodes: Array<{ id: string; name: string; kind: string; host: string; online: boolean }>; snapshots: Record<string, unknown[]>; setups: never[] };

const net = (raw: unknown[]) =>
  hardwareSnapshotSchema.parse({
    schemaVersion: 1, agentVersion: "0.7.0", hostname: "x", transport: "ws", timestampMs: 0,
    cpu: { model: "m", cores: 1, usagePct: null, tempC: null, packagePowerW: null }, memory: { totalBytes: 1, usedBytes: 0 }, gpus: [], network: raw,
  }).network;

const topology: Topology = deriveTopology({
  nodes: fixture.nodes,
  network: Object.fromEntries(Object.entries(fixture.snapshots).map(([id, raw]) => [id, net(raw)])),
  setups: [],
});
const id = (name: string) => fixture.nodes.find((n) => n.name === name)!.id;
const host = (name: string) => fixture.nodes.find((n) => n.name === name)!.host;
const deps = { listNodes: async () => fixture.nodes, network: { topology: async () => ({ ...topology, generatedAt: "x" }) } };

describe("fabric push hosts", () => {
  it("lists the destination's address on both lanes of a direct cable, none for a non-adjacent pair", () => {
    expect(fabricHostsFor(topology, id("DGX-1"), id("DGX-2"))).toEqual(["10.100.112.1", "10.100.113.1"]);
    expect(fabricHostsFor(topology, id("DGX-2"), id("DGX-1"))).toEqual(["10.100.112.2", "10.100.113.2"]);
    expect(fabricHostsFor(topology, id("DGX-1"), id("DGX-3"))).toEqual([]); // ring: two hops
    expect(nodeForFabricIp(topology, "10.100.113.1")).toBe(id("DGX-2"));
    expect(nodeForFabricIp(topology, "10.0.10.5")).toBeNull();
  });

  it("rewrites a direct push to per-lane fabric hosts, keeping the cache user and no LAN host", async () => {
    const params = { name: "GLM-5.3", hosts: [`piresbruno@${host("DGX-2")}`], jobs: 4 };
    expect(await rewritePushHosts(deps, id("DGX-1"), params)).toEqual({
      name: "GLM-5.3",
      hosts: ["piresbruno@10.100.112.1", "piresbruno@10.100.113.1"],
      jobs: 4,
      // IRI-182: the destination is resolved once, here, for the settle.
      _destNodeIds: [id("DGX-2")],
    });
  });

  it("IRI-177: refuses every push that would leave the fabric", async () => {
    // Ring: DGX-1 and DGX-3 have a node between them.
    await expect(rewritePushHosts(deps, id("DGX-1"), { name: "m", hosts: [host("DGX-3")] })).rejects.toThrow(/DGX-1 has no up fabric link to DGX-3.*never uses the LAN/);
    await expect(rewritePushHosts(deps, id("DGX-1"), { name: "m", hosts: ["elsewhere.lan"] })).rejects.toThrow(/not a registered node/);
    await expect(rewritePushHosts(deps, id("DGX-1"), { name: "m", hosts: [] })).rejects.toThrow(/at least one destination host/);
    await expect(rewritePushHosts(deps, id("DGX-1"), { name: "m", hosts: [host("DGX-2"), 7] })).rejects.toThrow(/at least one destination host/);
    // The user part goes to ssh on the node: it must be a plain account name.
    for (const user of ["-oProxyCommand=x", "a b", "", "a;b", "$(id)"]) {
      await expect(rewritePushHosts(deps, id("DGX-1"), { name: "m", hosts: [`${user}@${host("DGX-2")}`] })).rejects.toThrow(/not a valid account name/);
    }
    // No topology is not a licence to use the LAN.
    const broken = { listNodes: async () => fixture.nodes, network: { topology: async () => Promise.reject(new Error("down")) } };
    await expect(rewritePushHosts(broken as never, id("DGX-1"), { name: "m", hosts: [host("DGX-2")] })).rejects.toThrow(/topology is unavailable/);
    await expect(rewritePushHosts({ listNodes: async () => fixture.nodes, network: null }, id("DGX-1"), { name: "m", hosts: [host("DGX-2")] })).rejects.toThrow(/topology is unavailable/);
    // The old LAN markers cannot be used to get past the rule.
    await expect(rewritePushHosts(deps, id("DGX-1"), { name: "m", hosts: [host("DGX-3")], _fabricFallback: true, _remediated: true })).rejects.toThrow(/no up fabric link/);
    // A fabric address of a node the source is not cabled to is refused too.
    await expect(rewritePushHosts(deps, id("DGX-3"), { name: "m", hosts: ["10.100.112.1"] })).resolves.toMatchObject({ hosts: ["10.100.114.1", "10.100.115.1"] });
    await expect(rewritePushHosts(deps, id("DGX-4"), { name: "m", hosts: ["10.100.112.1"] })).rejects.toThrow(/DGX-4 has no up fabric link to DGX-2/);
  });

  it("IRI-182: records the destination node once, and never takes it from the caller", async () => {
    const out = await rewritePushHosts(deps, id("DGX-1"), { name: "m", hosts: [host("DGX-2"), "10.100.113.1"], _destNodeIds: [id("DGX-4"), "x"] });
    expect(out._destNodeIds).toEqual([id("DGX-2")]);
  });

  it("keeps a remediated re-push on the fabric addresses whose keys were pinned", async () => {
    // Review U2: the remediator pinned host keys for exactly these hosts.
    const remediated = { name: "m", hosts: ["piresbruno@10.100.112.1", "piresbruno@10.100.113.1"], _remediated: true, _lanHosts: ["x"] };
    expect(await rewritePushHosts(deps, id("DGX-1"), remediated)).toEqual({ name: "m", hosts: ["piresbruno@10.100.112.1", "piresbruno@10.100.113.1"], _remediated: true, _destNodeIds: [id("DGX-2")] });
    // A re-push given only one of the lanes stays on that lane.
    expect(await rewritePushHosts(deps, id("DGX-1"), { name: "m", hosts: ["10.100.113.1"], _remediated: true })).toMatchObject({ hosts: ["10.100.113.1"] });
  });

  it("resolves registry hosts and fabric addresses to nodes", async () => {
    expect(await nodeIdForHost(deps, host("DGX-2"))).toBe(id("DGX-2"));
    expect(await nodeIdForHost(deps, "10.100.112.1")).toBe(id("DGX-2"));
    expect(await nodeIdForHost(deps, "10.9.9.9")).toBeNull();
  });
});

describe("push remediation over the fabric", () => {
  const nodes = fixture.nodes.map((n) => ({ id: n.id, host: n.host, cacheUser: "piresbruno" }));
  const resolveNodeId = (h: string) => nodeIdForHost(deps, h);

  function remediator() {
    const created: Array<{ nodeId: string; kind: string; params: Record<string, unknown> }> = [];
    const jobs = {
      create: vi.fn(async (nodeId: string, kind: string, params: Record<string, unknown>) => {
        created.push({ nodeId, kind, params });
        return { id: `${kind}-${created.length}` } as never;
      }),
      get: vi.fn(async (jobId: string) => {
        const output = jobId.startsWith("transfer-key-ensure")
          ? [{ seq: 0, line: "IRORI_TRANSFER_PUBKEY=ssh-ed25519 AAAA irori-transfer" }]
          : jobId.startsWith("transfer-key-authorize")
            ? [{ seq: 0, line: "IRORI_HOSTKEY=ssh-ed25519 BBBB root@dgx2" }]
            : [];
        return { id: jobId, status: "succeeded", output } as never;
      }),
    };
    const remediate = createPushRemediation({ jobs, getNode: async (nid) => nodes.find((n) => n.id === nid) ?? null, getNodes: async () => nodes, resolveNodeId });
    return { remediate, created };
  }

  const settle = () => new Promise((r) => setTimeout(r, 30));

  it("IRI-177: an unreachable fabric destination gets no LAN retry", async () => {
    const { remediate, created } = remediator();
    remediate({
      jobId: "j1",
      nodeId: id("DGX-1"),
      params: { name: "m", hosts: ["piresbruno@10.100.112.1", "piresbruno@10.100.113.1"], jobs: 4, _lanHosts: [`piresbruno@${host("DGX-2")}`] },
      output: [{ seq: 0, line: "IRORI_PREFLIGHT (piresbruno@10.100.112.1): unreachable — Connection timed out" }],
    });
    await settle();
    expect(created).toEqual([]);
  });

  it("finds the destination by fabric address and pins the host key for every lane", async () => {
    const { remediate, created } = remediator();
    remediate({
      jobId: "j2",
      nodeId: id("DGX-1"),
      params: { name: "m", hosts: ["piresbruno@10.100.112.1", "piresbruno@10.100.113.1"], jobs: 4, },
      output: [
        { seq: 0, line: "IRORI_PREFLIGHT (piresbruno@10.100.112.1): destination host key not pinned — the hub wires the pair automatically" },
        { seq: 1, line: "IRORI_PREFLIGHT (piresbruno@10.100.113.1): destination host key not pinned — the hub wires the pair automatically" },
      ],
    });
    await settle();
    expect(created.map((c) => `${c.kind}@${fixture.nodes.find((n) => n.id === c.nodeId)!.name}`)).toEqual([
      "transfer-key-ensure@DGX-1",
      "transfer-key-authorize@DGX-2",
      "transfer-hostkey-pin@DGX-1",
      "transfer-hostkey-pin@DGX-1",
      "push@DGX-1",
    ]);
    expect(created.filter((c) => c.kind === "transfer-hostkey-pin").map((c) => c.params.hostKeys)).toEqual([
      ["10.100.112.1 ssh-ed25519 BBBB"],
      ["10.100.113.1 ssh-ed25519 BBBB"],
    ]);
    expect(created.at(-1)!.params).toMatchObject({ hosts: ["piresbruno@10.100.112.1", "piresbruno@10.100.113.1"], _remediated: true });
  });
});

/** IRI-181 (ADR-0025): the data transport is the hub's decision, off by default. */
describe("push data transport", () => {
  const params = { name: "m", hosts: ["op@10.100.112.1"], jobs: 8 };
  const gate = (setting: "ssh" | "rsyncd", version: string | null) => ({ setting: async () => setting, sourceVersion: async () => version });

  it("uses rsyncd only when switched on and the source modelctl supports it", async () => {
    expect(await applyPushTransport(gate("rsyncd", "0.26.0"), params)).toEqual({ ...params, transport: "rsyncd" });
    expect(await applyPushTransport(gate("rsyncd", "1.2.0"), params)).toEqual({ ...params, transport: "rsyncd" });
    for (const version of ["0.25.1", null, "garbage", "0.26"]) expect(await applyPushTransport(gate("rsyncd", version), params)).toEqual(params);
    expect(await applyPushTransport(gate("ssh", "0.26.0"), params)).toEqual(params);
  });

  it("never lets the caller choose the transport", async () => {
    const asked = { ...params, transport: "rsyncd" };
    expect(await applyPushTransport(gate("ssh", "0.26.0"), asked)).toEqual(params);
    expect(await applyPushTransport(gate("rsyncd", "0.25.1"), asked)).toEqual(params);
    expect(await applyPushTransport(gate("rsyncd", "0.26.0"), { ...params, transport: "anything" })).toEqual({ ...params, transport: "rsyncd" });
  });

  it("is consulted only for a push on a direct link, and a caller's value never survives", async () => {
    const decide = async (p: Record<string, unknown>) => ({ ...p, transport: "rsyncd" });
    // Ring fixture: DGX-1 and DGX-2 share a cable.
    const direct = await rewritePushHosts(deps, id("DGX-1"), { name: "m", hosts: [`op@${host("DGX-2")}`], transport: "ssh" }, decide);
    expect(direct).toEqual({ name: "m", hosts: ["op@10.100.112.1", "op@10.100.113.1"], transport: "rsyncd", _destNodeIds: [id("DGX-2")] });
    // Without a decider, or for a caller that asked, there is no transport.
    expect(await rewritePushHosts(deps, id("DGX-1"), { name: "m", hosts: [host("DGX-2")], transport: "rsyncd" })).toEqual({ name: "m", hosts: ["10.100.112.1", "10.100.113.1"], _destNodeIds: [id("DGX-2")] });
    // A switched subnet is a fabric path for ADR-0024 but not a private cable.
    const sw = { id: "sw", subnet: "10.9.0.0/24", members: [
      { nodeId: id("DGX-1"), iface: "p9", ip: "10.9.0.1", mac: null, mtu: null, speedMbps: null, operState: "up", rdma: null },
      { nodeId: id("DGX-3"), iface: "p9", ip: "10.9.0.3", mac: null, mtu: null, speedMbps: null, operState: "up", rdma: null },
    ] };
    const switched = { listNodes: async () => fixture.nodes, network: { topology: async () => ({ ...topology, switches: [sw], generatedAt: "x" }) } };
    const called = vi.fn(decide);
    expect(await rewritePushHosts(switched, id("DGX-1"), { name: "m", hosts: [host("DGX-3")], transport: "rsyncd" }, called)).toEqual({ name: "m", hosts: ["10.9.0.3"], _destNodeIds: [id("DGX-3")] });
    expect(called).not.toHaveBeenCalled();
  });

  it("falls back to ssh when the setting or the version cannot be read", async () => {
    const broken = async () => Promise.reject(new Error("db down"));
    expect(await applyPushTransport({ setting: broken, sourceVersion: async () => "0.26.0" }, params)).toEqual(params);
    expect(await applyPushTransport({ setting: async () => "rsyncd", sourceVersion: broken }, params)).toEqual(params);
  });
});
