import type { PowerEvent, PowerRestore, SetupInfo } from "@irori/core";
import type { JsonSetting } from "./power-settings.js";

/**
 * IR-361 (ADR-0030): bring serving back after a scheduled shutdown or a fleet
 * restart. Before the power action the hub records every Irori setup that is
 * starting or running on an affected node. A recorded setup is started again
 * once every node it spans has said hello since the record was made and the
 * row no longer claims to be running (an offline head keeps its last status
 * until the driver-truth poll corrects it). Records older than 24 h are
 * dropped: a node powered on by hand days later must not start serving on
 * its own. A manual shutdown records nothing.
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
  /** A node's agent said hello. */
  noteOnline(nodeId: string): void;
  /** Start every recorded setup whose nodes are back; drop expired records. */
  tryRestore(): Promise<void>;
}

const members = (s: Pick<SetupInfo, "headNodeId" | "nodes">): string[] => [s.headNodeId, ...s.nodes.map((n) => n.nodeId)];

export function createPowerRestore(deps: PowerRestoreDeps): PowerRestoreService {
  const now = deps.now ?? Date.now;
  const onlineSince = new Map<string, number>();
  let busy = false;

  function event(kind: PowerEvent["kind"], nodeId: string | null, summary: string): void {
    deps.emit({ type: "power", serverTimeMs: now(), nodeId, kind, summary });
  }

  return {
    async record(nodeIds) {
      const affected = new Set(nodeIds);
      const serving = (await deps.listSetups()).filter((s) => (s.status === "running" || s.status === "starting") && members(s).some((n) => affected.has(n)));
      if (serving.length === 0) return;
      const current = await deps.setting.get();
      const t = now();
      for (const s of serving) current[s.id] = { name: s.name, nodeIds: members(s), recordedAtMs: t };
      await deps.setting.set(current);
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
        let changed = false;
        for (const id of ids) {
          const r = records[id]!;
          const setup = setups.get(id);
          if (setup === undefined) {
            delete records[id];
            changed = true;
            continue;
          }
          if (t - r.recordedAtMs > RESTORE_TTL_MS) {
            delete records[id];
            changed = true;
            event("restore-failed", r.nodeIds[0] ?? null, `${r.name} · not restored: its nodes did not come back within 24 h`);
            continue;
          }
          // Every node it spans must be online and must have come back since the record.
          const back = r.nodeIds.every((n) => online.has(n) && (onlineSince.get(n) ?? 0) > r.recordedAtMs);
          if (!back) continue;
          if (setup.status === "running" || setup.status === "starting" || setup.status === "stopping") {
            const lastBack = Math.max(...r.nodeIds.map((n) => onlineSince.get(n) ?? 0));
            if (t - lastBack >= RUNNING_GRACE_MS) {
              // Genuinely serving (not a stale pre-shutdown status): nothing to do.
              delete records[id];
              changed = true;
            }
            continue;
          }
          delete records[id];
          changed = true;
          try {
            await deps.startSetup(id);
            event("restore-started", r.nodeIds[0] ?? null, `${r.name} · restarted after the power cycle`);
          } catch (err: unknown) {
            event("restore-failed", r.nodeIds[0] ?? null, `${r.name} · restart after the power cycle failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 500));
          }
        }
        if (changed) await deps.setting.set(records);
      } finally {
        busy = false;
      }
    },
  };
}
