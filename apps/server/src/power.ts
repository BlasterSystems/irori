import type { AgentHub } from "./hub.js";

/**
 * IR-355 / IR-356: power dispatch shared by the per-node and fleet routes.
 * Each node gets one outcome; the HTTP status is what a single-node route
 * answers with that outcome.
 */

/** Seconds between the agent's ack and the poweroff/reboot. */
export const POWER_GRACE_S = 10;

export type PowerAction = "shutdown" | "reboot";
export type PowerOutcome = "scheduled" | "offline" | "too-old" | "failed";

export interface PowerResult {
  status: PowerOutcome;
  httpStatus: number;
  error: string | null;
}

export type PowerHub = Pick<AgentHub, "online" | "shutdownNode" | "rebootNode" | "supportsReboot">;

export async function dispatchPower(hub: PowerHub, action: PowerAction, nodeId: string, origin: string): Promise<PowerResult> {
  // IR-355: an agent without the reboot capability is refused here, never
  // sent a shutdown in its place. Online is checked first so an offline
  // node is reported as offline, not as too old.
  if (action === "reboot") {
    if (!hub.online().has(nodeId)) return { status: "offline", httpStatus: 504, error: "node agent offline" };
    if (!hub.supportsReboot(nodeId)) {
      return { status: "too-old", httpStatus: 409, error: "the node's agent is too old to reboot — update the agent" };
    }
  }
  const reply = action === "shutdown" ? await hub.shutdownNode(nodeId, POWER_GRACE_S, origin) : await hub.rebootNode(nodeId, POWER_GRACE_S, origin);
  if (reply === null) return { status: "offline", httpStatus: 504, error: "node agent offline or no reply" };
  if (!reply.ok) return { status: "failed", httpStatus: 502, error: reply.error ?? `${action} dispatch failed` };
  return { status: "scheduled", httpStatus: 200, error: null };
}
