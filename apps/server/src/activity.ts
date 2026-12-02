import type { LlmLivePort, LlmPortSnapshot } from "@irori/core";

/**
 * IR-360 (ADR-0030): the inference-activity guard's memory. One timestamp per
 * node — the last time any signal showed a request — kept in memory only (the
 * IR-326 ephemeral rule). Signals: the LLM probe's running/waiting requests,
 * a rising generated-token counter, and the capture proxy's in-flight or
 * windowed request count.
 *
 * After a hub start every node counts as active for one window: a restart
 * must never make a busy node look idle.
 */

export const ACTIVITY_WINDOW_MS = 10 * 60_000;

export interface ActivityTracker {
  noteProbe(nodeId: string, ports: LlmPortSnapshot[]): void;
  noteLive(nodeId: string, ports: LlmLivePort[]): void;
  /** True when the node showed a request within `windowMs` (or the hub is still warming up). */
  isBusy(nodeId: string, windowMs?: number): boolean;
  lastActiveAt(nodeId: string): number | null;
}

export function createActivityTracker(now: () => number = Date.now): ActivityTracker {
  const startedAt = now();
  const last = new Map<string, number>();
  /** Last generated-token counter per node:port. */
  const generated = new Map<string, number>();

  function mark(nodeId: string): void {
    last.set(nodeId, now());
  }

  return {
    noteProbe(nodeId, ports) {
      let active = false;
      for (const p of ports) {
        if ((p.queueRunning ?? 0) > 0 || (p.queueWaiting ?? 0) > 0) active = true;
        const g = p.tokens?.generated ?? null;
        if (g !== null) {
          const key = `${nodeId}:${p.port}`;
          const prev = generated.get(key);
          if (prev !== undefined && g > prev) active = true;
          generated.set(key, g);
        }
      }
      if (active) mark(nodeId);
    },
    noteLive(nodeId, ports) {
      if (ports.some((p) => p.inFlight > 0 || p.requests > 0)) mark(nodeId);
    },
    isBusy(nodeId, windowMs = ACTIVITY_WINDOW_MS) {
      const t = now();
      if (t - startedAt < windowMs) return true;
      const at = last.get(nodeId);
      return at !== undefined && t - at < windowMs;
    },
    lastActiveAt(nodeId) {
      return last.get(nodeId) ?? null;
    },
  };
}
