import { isWolReady, type HardwareSnapshot, type NodeInfo, type PowerSchedule, type PowerScheduleState, type ScheduleNodeStatus, type WolState } from "@irori/core";
import type { JobLive } from "./jobs";
import type { LlmLiveEntry } from "./live";

/**
 * IR-357: the top-bar Power panel — API wrappers and the pure rules the
 * panel and its badge share (Wake-on-LAN readiness, busy-node warnings).
 */

export type FleetAction = "shutdown" | "reboot";
export type PowerOutcome = "scheduled" | "offline" | "too-old" | "failed";

export interface FleetPowerNode {
  id: string;
  name: string;
  online: boolean;
  canReboot: boolean;
  canSetWol: boolean;
  /** IR-360: the agent can arm an ACPI wake timer (scheduled power-on). */
  canTimedWake: boolean;
  wol: WolState | null;
  /** Set when the node is left out of fleet actions: the hub runs on it, or its host name does not resolve. */
  excluded: "hub-host" | "unresolved" | null;
}

export interface FleetArm {
  confirmToken: string;
  expiresAt: string;
  nodes: Array<{ id: string; name: string; online: boolean; canReboot: boolean }>;
  excluded: Array<{ id: string; name: string; reason: "hub-host" | "unresolved" }>;
}

export interface FleetResult {
  id: string;
  name: string;
  status: PowerOutcome;
  error: string | null;
}

async function jsonOrThrow<T>(res: Response): Promise<T> {
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = body !== null && typeof body === "object" && "error" in body ? String((body as { error: unknown }).error) : `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return body as T;
}

const JSON_POST = { method: "POST", headers: { "content-type": "application/json" } } as const;

export async function fetchFleetPower(signal?: AbortSignal): Promise<FleetPowerNode[]> {
  const res = await fetch("/api/v1/fleet/power", { headers: { accept: "application/json" }, signal });
  return (await jsonOrThrow<{ nodes: FleetPowerNode[] }>(res)).nodes;
}

/** Step 1 of a fleet action: the hub returns the exact node list it will act on. */
export async function armFleetPower(action: FleetAction): Promise<FleetArm> {
  return jsonOrThrow<FleetArm>(await fetch(`/api/v1/fleet/power/${action}`, { ...JSON_POST, body: "{}" }));
}

/** Step 2: dispatch to the armed list; one result per node. */
export async function confirmFleetPower(action: FleetAction, confirmToken: string): Promise<FleetResult[]> {
  const res = await fetch(`/api/v1/fleet/power/${action}`, { ...JSON_POST, body: JSON.stringify({ confirmToken, origin: "web (Power panel)" }) });
  return (await jsonOrThrow<{ results: FleetResult[] }>(res)).results;
}

/** IR-354: enable Wake-on-LAN on one node; returns the state read back. */
export async function enableWol(nodeId: string): Promise<WolState | null> {
  const res = await fetch(`/api/v1/nodes/${encodeURIComponent(nodeId)}/wol`, { ...JSON_POST, body: "{}" });
  return (await jsonOrThrow<{ wol: WolState | null }>(res)).wol;
}

export type WolReadiness = "ready" | "off" | "not-persistent" | "unsupported" | "unknown";

/** One word for a port's Wake-on-LAN state; unknown is never shown as off. */
export function wolReadiness(wol: WolState | null | undefined): WolReadiness {
  if (wol === null || wol === undefined) return "unknown";
  if (isWolReady(wol)) return "ready";
  if (!wol.supports.includes("g")) return "unsupported";
  if (!wol.wakeOn.includes("g")) return "off";
  return "not-persistent";
}

/** Can the Enable button fix this node? */
export function canEnable(n: Pick<FleetPowerNode, "online" | "canSetWol" | "wol">): boolean {
  const r = wolReadiness(n.wol);
  return n.online && n.canSetWol && (r === "off" || r === "not-persistent");
}

/**
 * The top-bar badge: online Sparks whose port is known and not wake-ready.
 * Live snapshots carry the reading, so the badge needs no extra request.
 */
export function notWakeReadyCount(nodes: Iterable<NodeInfo>, snapshots: ReadonlyMap<string, HardwareSnapshot>): number {
  let n = 0;
  for (const node of nodes) {
    if (node.kind !== "spark" || !node.enabled || !node.online) continue;
    const r = wolReadiness(snapshots.get(node.id)?.wol);
    if (r === "off" || r === "not-persistent") n += 1;
  }
  return n;
}

/** A live capture block counts as serving when it saw a request or one is in flight. */
function isServing(entry: LlmLiveEntry | undefined): boolean {
  return entry !== undefined && entry.ports.some((p) => p.inFlight > 0 || p.requests > 0);
}

/** Why a node is busy right now (shown on the confirm step), or null. */
export function busyReason(nodeId: string, llmLive: ReadonlyMap<string, LlmLiveEntry>, jobs: Iterable<JobLive>): string | null {
  if (isServing(llmLive.get(nodeId))) return "serving requests";
  for (const j of jobs) if (j.nodeId === nodeId && (j.status === "running" || j.status === "queued")) return `${j.kind} job running`;
  return null;
}

export function outcomeLabel(s: PowerOutcome, action: FleetAction): string {
  switch (s) {
    case "scheduled":
      return action === "shutdown" ? "powering off" : "restarting";
    case "offline":
      return "offline — skipped";
    case "too-old":
      return "agent too old — skipped";
    case "failed":
      return "failed";
  }
}

// ─── IR-360: daily schedule ──────────────────────────────────────────────────

export interface ScheduleView {
  schedule: PowerSchedule;
  state: PowerScheduleState;
  timezone: string;
  next: { shutdownAt: string; wakeAt: string | null } | null;
}

export async function fetchPowerSchedule(signal?: AbortSignal): Promise<ScheduleView> {
  return jsonOrThrow<ScheduleView>(await fetch("/api/v1/power/schedule", { headers: { accept: "application/json" }, signal }));
}

export async function putPowerSchedule(schedule: PowerSchedule): Promise<ScheduleView> {
  return jsonOrThrow<ScheduleView>(await fetch("/api/v1/power/schedule", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(schedule) }));
}

export const SCHEDULE_STATUS_TEXT: Record<ScheduleNodeStatus, string> = {
  pending: "waiting",
  busy: "serving — retrying every 5 min",
  shutdown: "shut down, power-on armed",
  "shutdown-no-wake": "shut down, no power-on",
  offline: "already offline",
  "skipped-busy": "skipped — busy for 2 h",
  removed: "left out — removed from the schedule",
  failed: "failed",
};

/** A wall-clock instant in the hub timezone, e.g. "Thu 07:00". */
export function hubTime(iso: string, tz: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(iso));
}

/** Why a node is left out of fleet actions and the schedule. */
export function excludedText(reason: "hub-host" | "unresolved"): string {
  return reason === "hub-host" ? "hub runs here, left out of fleet actions" : "host name does not resolve, left out of fleet actions";
}
