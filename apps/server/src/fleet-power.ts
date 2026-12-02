import { lookup } from "node:dns/promises";
import os from "node:os";
import { dispatchPower, type PowerAction, type PowerHub, type PowerOutcome } from "./power.js";

/**
 * IR-356: fleet-wide shutdown/reboot. Targets are enabled Sparks only, minus
 * the node the hub itself runs on (powering it off would take the hub — and
 * the scheduled power-on — down with it). Shared by the fleet routes and the
 * daily schedule (IR-360).
 */

export interface FleetTarget {
  id: string;
  name: string;
}

export interface FleetExcluded extends FleetTarget {
  /** `hub-host`: the hub runs there (detected or IRORI_HUB_NODES); `unresolved`: its host name does not resolve, so it could be the hub's own machine. */
  reason: "hub-host" | "unresolved";
}

export interface FleetNodeResult extends FleetTarget {
  status: PowerOutcome;
  error: string | null;
}

export type HostResolver = (host: string) => Promise<string[]>;

const defaultResolve: HostResolver = async (host) => {
  try {
    return (await lookup(host, { all: true })).map((a) => a.address);
  } catch {
    return [];
  }
};

/** Addresses of this hub process's own interfaces (loopback included). */
export function localAddresses(): Set<string> {
  const out = new Set<string>();
  for (const infos of Object.values(os.networkInterfaces())) for (const i of infos ?? []) out.add(i.address);
  return out;
}

/** Loopback in any form (`127.0.1.1` is the Debian/DGX OS hostname mapping). */
function isLoopback(addr: string): boolean {
  return addr.startsWith("127.") || addr === "::1" || addr.startsWith("::ffff:127.");
}

/**
 * Where does `host` (IP literal or name) point? `hub` = the machine this hub
 * process runs on, `unresolved` = a name that does not resolve (fail closed:
 * it could be this machine), `other` = elsewhere. Detection cannot see the
 * host from inside a container, so IRORI_HUB_NODES names such nodes explicitly.
 */
export async function hostPlacement(host: string, local: Set<string>, resolve: HostResolver = defaultResolve): Promise<"hub" | "unresolved" | "other"> {
  const literal = /^[\d.]+$|:/.test(host);
  const addrs = literal ? [host] : await resolve(host);
  if (addrs.length === 0) return "unresolved";
  return addrs.some((a) => isLoopback(a) || local.has(a)) ? "hub" : "other";
}

/** Does `host` point at the machine the hub runs on? */
export async function isHubHost(host: string, local: Set<string>, resolve: HostResolver = defaultResolve): Promise<boolean> {
  return (await hostPlacement(host, local, resolve)) === "hub";
}

/** IRORI_HUB_NODES: comma-separated node ids or names the hub runs on (containers cannot detect it). */
export function hubNodesFromEnv(value: string | undefined = process.env.IRORI_HUB_NODES): Set<string> {
  return new Set((value ?? "").split(",").map((v) => v.trim()).filter((v) => v.length > 0));
}

/** Enabled Sparks (optionally narrowed to `only`), with the hub's own host split off. */
export async function fleetTargets(
  nodes: Array<{ id: string; name: string; kind: string; enabled: boolean; host: string }>,
  opts: { only?: readonly string[]; local?: Set<string>; resolve?: HostResolver; hubNodes?: Set<string> } = {},
): Promise<{ targets: FleetTarget[]; excluded: FleetExcluded[] }> {
  const local = opts.local ?? localAddresses();
  const hubNodes = opts.hubNodes ?? hubNodesFromEnv();
  const only = opts.only === undefined ? null : new Set(opts.only);
  const targets: FleetTarget[] = [];
  const excluded: FleetExcluded[] = [];
  for (const n of nodes) {
    if (n.kind !== "spark" || !n.enabled) continue;
    if (only !== null && !only.has(n.id)) continue;
    if (hubNodes.has(n.id) || hubNodes.has(n.name)) {
      excluded.push({ id: n.id, name: n.name, reason: "hub-host" });
      continue;
    }
    const placement = await hostPlacement(n.host, local, opts.resolve);
    if (placement === "other") targets.push({ id: n.id, name: n.name });
    else excluded.push({ id: n.id, name: n.name, reason: placement === "hub" ? "hub-host" : "unresolved" });
  }
  return { targets, excluded };
}

/** Dispatch one action to every target in parallel; one result per node. */
export async function dispatchFleet(hub: PowerHub, action: PowerAction, targets: FleetTarget[], origin: string): Promise<FleetNodeResult[]> {
  return Promise.all(
    targets.map(async (t) => {
      try {
        const r = await dispatchPower(hub, action, t.id, origin);
        return { ...t, status: r.status, error: r.error };
      } catch (err: unknown) {
        return { ...t, status: "failed" as const, error: err instanceof Error ? err.message : String(err) };
      }
    }),
  );
}
