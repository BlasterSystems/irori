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
  reason: "hub-host";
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

/** Does `host` (IP literal or name) point at the machine the hub runs on? */
export async function isHubHost(host: string, local: Set<string>, resolve: HostResolver = defaultResolve): Promise<boolean> {
  const addrs = /^[\d.]+$|:/.test(host) ? [host] : await resolve(host);
  return addrs.some((a) => local.has(a));
}

/** Enabled Sparks (optionally narrowed to `only`), with the hub's own host split off. */
export async function fleetTargets(
  nodes: Array<{ id: string; name: string; kind: string; enabled: boolean; host: string }>,
  opts: { only?: readonly string[]; local?: Set<string>; resolve?: HostResolver } = {},
): Promise<{ targets: FleetTarget[]; excluded: FleetExcluded[] }> {
  const local = opts.local ?? localAddresses();
  const only = opts.only === undefined ? null : new Set(opts.only);
  const targets: FleetTarget[] = [];
  const excluded: FleetExcluded[] = [];
  for (const n of nodes) {
    if (n.kind !== "spark" || !n.enabled) continue;
    if (only !== null && !only.has(n.id)) continue;
    if (await isHubHost(n.host, local, opts.resolve)) excluded.push({ id: n.id, name: n.name, reason: "hub-host" });
    else targets.push({ id: n.id, name: n.name });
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
