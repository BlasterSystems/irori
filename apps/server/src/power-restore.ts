import type { PowerEvent, PowerRestore, SetupInfo } from "@irori/core";
import type { JsonSetting } from "./power-settings.js";

/**
 * IR-361 (ADR-0030): bring serving back after a scheduled shutdown or a fleet
 * restart. Before the power action the hub records every Irori setup that is
 * starting or running on an affected node, with the nodes actually being
 * power-cycled. It is started again once every node it spans is online, each
 * power-cycled node has said hello since its record, and the row no longer
 * claims to be running (an offline head keeps its last status
 * until the driver-truth poll corrects it). Records older than 24 h are
 * dropped: a node powered on by hand days later must not start serving on
 * its own. A manual shutdown records nothing. A node that did not go down
 * (refused or unanswered dispatch) is forgotten, and so is a setup the
 * operator stops through the API.
 */

export const RESTORE_TTL_MS = 24 * 3_600_000;
/** A row still "running" this long after its nodes came back really is running. */
export const RUNNING_GRACE_MS = 10 * 60_000;

export interface PowerRestoreDeps {
  setting: JsonSetting<PowerRestore>;
  listSetups: () => Promise<SetupInfo[]>;
  startSetup: (id: string) => Promise<unknown>;
  online: () => ReadonlySet<string>;
  emit: (event: PowerEvent) => void;
  now?: () => number;
}

export interface PowerRestoreService {
  /** Record the setups serving on these nodes (call right before the power action). */
  record(nodeIds: readonly string[]): Promise<void>;
  /** These nodes did not go down after all: they are not waited for, and a record left with none is dropped. */
  forget(nodeIds: readonly string[]): Promise<void>;
  /** The operator stopped this setup: never restart it from an older record. */
  forgetSetup(setupId: string): Promise<void>;
  /** A node's agent said hello. */
  noteOnline(nodeId: string): void;
  /** Start every recorded setup whose nodes are back; drop expired records. */
  tryRestore(): Promise<void>;
}

const members = (s: Pick<SetupInfo, "headNodeId" | "nodes">): string[] => [s.headNodeId, ...s.nodes.map((n) => n.nodeId)];

export function createPowerRestore(deps: PowerRestoreDeps): PowerRestoreService {
  const now = deps.now ?? Date.now;
  const onlineSince = new Map<string, number>();
  /** When the operator last stopped each setup (a stop during a restore pass wins). */
  const stoppedAt = new Map<string, number>();
  let busy = false;
  /** Every read-modify-write of the setting runs through this chain (no lost updates). */
  let chain: Promise<unknown> = Promise.resolve();
  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = chain.then(fn, fn);
    chain = run.catch(() => {});
    return run;
  }

  function event(kind: PowerEvent["kind"], nodeId: string | null, summary: string): void {
    deps.emit({ type: "power", serverTimeMs: now(), nodeId, kind, summary });
  }

  return {
    record(nodeIds) {
      return serial(async () => {
      const affected = new Set(nodeIds);
      const serving = (await deps.listSetups()).filter((s) => (s.status === "running" || s.status === "starting") && members(s).some((n) => affected.has(n)));
      if (serving.length === 0) return;
      const current = await deps.setting.get();
      const t = now();
      for (const s of serving) {
        const cycled = { ...(current[s.id]?.cycled ?? {}) };
        for (const n of members(s)) if (affected.has(n)) cycled[n] = t;
        current[s.id] = { name: s.name, nodeIds: members(s), cycled };
      }
      await deps.setting.set(current);
      });
    },

    forget(nodeIds) {
      return serial(async () => {
      const gone = new Set(nodeIds);
      const current = await deps.setting.get();
      let changed = false;
      for (const [id, r] of Object.entries(current)) {
        const kept = Object.fromEntries(Object.entries(r.cycled).filter(([n]) => !gone.has(n)));
        if (Object.keys(kept).length === Object.keys(r.cycled).length) continue;
        changed = true;
        if (Object.keys(kept).length === 0) delete current[id];
        else current[id] = { ...r, cycled: kept };
      }
      if (changed) await deps.setting.set(current);
      });
    },

    forgetSetup(setupId) {
      stoppedAt.set(setupId, now());
      return serial(async () => {
        const current = await deps.setting.get();
        if (current[setupId] === undefined) return;
        delete current[setupId];
        await deps.setting.set(current);
      });
    },

    noteOnline(nodeId) {
      onlineSince.set(nodeId, now());
    },

    async tryRestore() {
      if (busy) return;
      busy = true;
      try {
        const records = await deps.setting.get();
        const ids = Object.keys(records);
        if (ids.length === 0) return;
        const t = now();
        const online = deps.online();
        const setups = new Map((await deps.listSetups()).map((s) => [s.id, s]));
        /** Records this pass settles, with the exact record it read (applied only if unchanged). */
        const settled = new Map<string, string>();
        const toStart: Array<{ id: string; name: string; nodeId: string | null }> = [];
        for (const id of ids) {
          const r = records[id]!;
          const key = JSON.stringify(r);
          const setup = setups.get(id);
          if (setup === undefined) {
            settled.set(id, key);
            continue;
          }
          const cycled = Object.entries(r.cycled);
          const firstAt = Math.min(...cycled.map(([, at]) => at));
          if (cycled.length === 0 || t - firstAt > RESTORE_TTL_MS) {
            settled.set(id, key);
            event("restore-failed", r.nodeIds[0] ?? null, `${r.name} · not restored: its nodes did not come back within 24 h`);
            continue;
          }
          // Every node it spans must be online; each power-cycled one must have come back since its record.
          const back = r.nodeIds.every((n) => online.has(n)) && cycled.every(([n, at]) => (onlineSince.get(n) ?? 0) > at);
          if (!back) continue;
          if (setup.status === "running" || setup.status === "starting" || setup.status === "stopping") {
            const lastBack = Math.max(...cycled.map(([n]) => onlineSince.get(n) ?? 0));
            // Genuinely serving (not a stale pre-shutdown status): nothing to do.
            if (t - lastBack >= RUNNING_GRACE_MS) settled.set(id, key);
            continue;
          }
          settled.set(id, key);
          toStart.push({ id, name: r.name, nodeId: r.nodeIds[0] ?? null });
        }
        // Settle first, so a slow start (up to the 15 s ack) can never be
        // repeated by the next pass, and apply only this pass's deletions:
        // a stop, forget or newer record that lands meanwhile is kept.
        const deleted = new Set<string>();
        if (settled.size > 0) {
          await serial(async () => {
            const current = await deps.setting.get();
            for (const [id, key] of settled) {
              if (current[id] !== undefined && JSON.stringify(current[id]) === key) {
                delete current[id];
                deleted.add(id);
              }
            }
            if (deleted.size > 0) await deps.setting.set(current);
          });
        }
        for (const s of toStart) {
          // Start only records this pass removed (an operator stop that got
          // there first already removed it), and never one stopped since.
          if (!deleted.has(s.id) || (stoppedAt.get(s.id) ?? Number.NEGATIVE_INFINITY) >= t) continue;
          try {
            await deps.startSetup(s.id);
            event("restore-started", s.nodeId, `${s.name} · restarted after the power cycle`);
          } catch (err: unknown) {
            event("restore-failed", s.nodeId, `${s.name} · restart after the power cycle failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 500));
          }
        }
      } finally {
        busy = false;
      }
    },
  };
}
