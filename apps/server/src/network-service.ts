import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { JobDispatchError } from "./jobs-service.js";
import { deriveTopology, directFabricHostsFor, expectedPeersOf, fabricHostsFor, nodeForFabricIp, pushTransportFor, type HardwareSnapshot, type LinkProbe, type NetworkEntry, type SetupInfo, type Topology } from "@irori/core";

/**
 * IRI-162 (ADR-0021): the hub's view of the RoCE fabric. The topology is
 * derived on request from the latest ring snapshot per node — never stored,
 * because the next snapshots rebuild it. Registry hosts are resolved (A
 * records, cached) so the push-path finding compares real addresses.
 */

export interface NetworkNodeRecord {
  id: string;
  name: string;
  kind: string;
  host: string;
}

export interface NetworkServiceDeps {
  listNodes: () => Promise<NetworkNodeRecord[]>;
  online: () => ReadonlySet<string>;
  latest: (nodeId: string) => HardwareSnapshot | undefined;
  listSetups: () => Promise<SetupInfo[]>;
  /** Injectable for tests; default resolves with the OS resolver. */
  resolveHost?: (host: string) => Promise<string[]>;
  now?: () => number;
}

export interface NetworkService {
  topology(): Promise<Topology & { generatedAt: string }>;
}

const HOST_CACHE_MS = 5 * 60_000;

async function defaultResolve(host: string): Promise<string[]> {
  const out = await lookup(host, { all: true, family: 4 });
  return out.map((a) => a.address);
}

export function createNetworkService(deps: NetworkServiceDeps): NetworkService {
  const now = deps.now ?? Date.now;
  const resolve = deps.resolveHost ?? defaultResolve;
  const hostCache = new Map<string, { at: number; addrs: string[] | undefined }>();

  async function hostAddrs(host: string): Promise<string[] | undefined> {
    if (isIP(host) !== 0) return [host];
    const hit = hostCache.get(host);
    if (hit !== undefined && now() - hit.at < HOST_CACHE_MS) return hit.addrs;
    let addrs: string[] | undefined;
    try {
      addrs = await resolve(host);
    } catch {
      addrs = undefined; // unresolvable: the finding stays unknown, never guessed
    }
    hostCache.set(host, { at: now(), addrs });
    return addrs;
  }

  return {
    async topology() {
      const [records, setups] = await Promise.all([deps.listNodes(), deps.listSetups().catch(() => [] as SetupInfo[])]);
      const online = deps.online();
      const network: Record<string, NetworkEntry[] | undefined> = {};
      const probes: Record<string, LinkProbe[] | undefined> = {};
      for (const r of records) {
        const snap = deps.latest(r.id);
        network[r.id] = snap?.network;
        probes[r.id] = snap?.linkProbes;
      }
      const nodes = await Promise.all(
        records.map(async (r) => {
          const addrs = r.kind === "nas" ? undefined : await hostAddrs(r.host);
          return { id: r.id, name: r.name, kind: r.kind, host: r.host, online: online.has(r.id), ...(addrs === undefined ? {} : { hostAddrs: addrs }) };
        }),
      );
      const topology = deriveTopology({
        nodes,
        network,
        probes,
        setups: setups.map((s) => ({ id: s.id, name: s.name, kind: s.kind, headNodeId: s.headNodeId, nodes: s.nodes, status: s.status })),
      });
      return { ...topology, generatedAt: new Date(now()).toISOString() };
    },
  };
}

/**
 * IRI-165: keeps each agent's expected fabric peers in step with the
 * topology. configFor() feeds the hub's config-update; tick() (every 60 s)
 * re-sends the config to online nodes whose peer set changed — a fresh
 * agent's first snapshot can arrive after its hello.
 */
export interface NetPeersSync {
  configFor(nodeId: string): Promise<{ netProbeIntervalS: number; netPeers: Array<{ iface: string; ip: string }> }>;
  tick(): Promise<void>;
  /** Forget what was sent (a settings change re-sends everything). */
  reset(): void;
}

export function createNetPeersSync(deps: {
  network: Pick<NetworkService, "topology">;
  probeIntervalS: () => number;
  online: () => ReadonlySet<string>;
  refreshConfig: (nodeId: string) => Promise<boolean>;
}): NetPeersSync {
  const sent = new Map<string, string>();
  const keyOf = (peers: Array<{ iface: string; ip: string }>): string => peers.map((p) => `${p.iface}/${p.ip}`).sort().join(",");
  return {
    async configFor(nodeId) {
      const netPeers = expectedPeersOf(await deps.network.topology(), nodeId);
      sent.set(nodeId, keyOf(netPeers));
      return { netProbeIntervalS: deps.probeIntervalS(), netPeers };
    },
    async tick() {
      const topology = await deps.network.topology();
      for (const nodeId of deps.online()) {
        if (!topology.nodes.some((n) => n.id === nodeId)) continue; // NAS / unknown
        const key = keyOf(expectedPeersOf(topology, nodeId));
        if (sent.get(nodeId) === key) continue;
        // configFor (called by the hub's config-update) records the new key.
        await deps.refreshConfig(nodeId).catch(() => false);
      }
    },
    reset() {
      sent.clear();
    },
  };
}

/**
 * IRI-167 / IRI-177 (ADR-0024): a push dials the destination's fabric
 * address on every up lane (modelctl `--host` fan-out) and nothing else. A
 * push whose destination has no up fabric path from the source is refused
 * here — the single place every push dispatch passes — instead of being sent
 * over the management LAN. Hosts that already are the destination's fabric
 * addresses (a remediation re-push, whose host keys were pinned for exactly
 * those addresses) are kept as given.
 */
export async function rewritePushHosts(
  deps: { listNodes: () => Promise<NetworkNodeRecord[]>; network: Pick<NetworkService, "topology"> | null },
  sourceId: string,
  params: Record<string, unknown>,
  /** IRI-181: chooses the data transport; consulted only when every dialled
   *  address is on a direct link (ADR-0025: never on a switched subnet). */
  decideTransport?: (params: Record<string, unknown>) => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  const raw = Array.isArray(params.hosts) ? params.hosts : [];
  const hosts = raw.filter((h): h is string => typeof h === "string" && h.length > 0);
  if (hosts.length === 0 || hosts.length !== raw.length) throw new JobDispatchError("push refused: it needs at least one destination host, each a non-empty string");
  if (deps.network === null) throw new JobDispatchError(`push refused: ${NO_TOPOLOGY}`);
  let nodes: NetworkNodeRecord[];
  let topology: Topology;
  try {
    [nodes, topology] = await Promise.all([deps.listNodes(), deps.network.topology()]);
  } catch {
    throw new JobDispatchError(`push refused: ${NO_TOPOLOGY}`);
  }
  const nameOf = (id: string): string => nodes.find((n) => n.id === id)?.name ?? id;
  const out: string[] = [];
  /** IRI-182: the nodes this push delivers to, resolved once, here. */
  const destIds: string[] = [];
  let allDirect = true;
  for (const target of hosts) {
    const at = target.indexOf("@");
    const user = at >= 0 ? target.slice(0, at) : null;
    const host = at >= 0 ? target.slice(at + 1) : target;
    // The agent hands each host to ssh: a user part must be a plain account
    // name, never something ssh could read as an option.
    if (user !== null && !SSH_USER_RE.test(user)) throw new JobDispatchError("push refused: the destination user is not a valid account name");
    const destId = nodes.find((n) => n.host === host)?.id ?? nodeForFabricIp(topology, host);
    if (destId === null) throw new JobDispatchError(`push refused: ${host} is not a registered node or one of its fabric addresses`);
    const ips = fabricHostsFor(topology, sourceId, destId);
    if (ips.length === 0) {
      throw new JobDispatchError(
        `push refused: ${nameOf(sourceId)} has no up fabric link to ${nameOf(destId)}. A push never uses the LAN (ADR-0024) — push from a node cabled to ${nameOf(destId)}.`,
      );
    }
    if (!destIds.includes(destId)) destIds.push(destId);
    const dialled = ips.includes(host) ? [host] : ips;
    const direct = directFabricHostsFor(topology, sourceId, destId);
    if (!dialled.every((ip) => direct.includes(ip))) allDirect = false;
    for (const ip of dialled) {
      const addr = user === null ? ip : `${user}@${ip}`;
      if (!out.includes(addr)) out.push(addr);
    }
  }
  // Legacy markers from the removed LAN retry must not reach the agent, and
  // the data transport is never the caller's choice.
  const { _lanHosts: _l, _fabricFallback: _f, transport: _t, _destNodeIds: _d, ...rest } = params;
  void _l;
  void _f;
  void _t;
  void _d;
  const routed = { ...rest, hosts: out, _destNodeIds: destIds };
  return decideTransport !== undefined && allDirect ? decideTransport(routed) : routed;
}

const SSH_USER_RE = /^[a-z_][a-z0-9_.-]{0,31}$/i;
const NO_TOPOLOGY = "the fabric topology is unavailable, and a push never uses the LAN (ADR-0024)";

/**
 * IRI-181 (ADR-0025): the hub alone decides how a push moves its bulk data,
 * at the one dispatch point — never the caller, whose `transport` param is
 * dropped. `rsyncd` (a one-shot, unencrypted rsync daemon on the fabric) is
 * used only when the owner switched it on AND the source's reported modelctl
 * supports it AND (decided by rewritePushHosts) the push runs on a direct
 * link. Any doubt — a setting or version that cannot be read — is ssh.
 */
export async function applyPushTransport(
  deps: { setting: () => Promise<"ssh" | "rsyncd">; sourceVersion: () => Promise<string | null> },
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { transport: _ignored, ...rest } = params;
  void _ignored;
  const setting = await deps.setting().catch(() => "ssh" as const);
  if (setting !== "rsyncd") return rest;
  const version = await deps.sourceVersion().catch(() => null);
  return pushTransportFor(setting, version) === "rsyncd" ? { ...rest, transport: "rsyncd" } : rest;
}

/** IRI-167: resolve a push target host (registry host or fabric address) to its node id. */
export async function nodeIdForHost(
  deps: { listNodes: () => Promise<NetworkNodeRecord[]>; network: Pick<NetworkService, "topology"> },
  host: string,
): Promise<string | null> {
  const nodes = await deps.listNodes();
  const byRegistry = nodes.find((n) => n.host === host);
  if (byRegistry !== undefined) return byRegistry.id;
  try {
    return nodeForFabricIp(await deps.network.topology(), host);
  } catch {
    return null;
  }
}
