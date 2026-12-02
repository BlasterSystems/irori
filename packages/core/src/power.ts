import { z } from "zod";

/**
 * IR-351: fleet power lifecycle — shapes shared by the hub, the agent and the
 * web. Kept in core so every side validates the same contract.
 */

const macRe = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/;

/** IR-353: last RJ45 MAC each node's agent reported (settings row), kept across hub restarts. */
export const reportedWolSchema = z.record(z.string().uuid(), z.object({ iface: z.string().min(1).max(15), mac: z.string().regex(macRe) }));
export type ReportedWol = z.infer<typeof reportedWolSchema>;

/** IR-359: an IANA zone name the runtime's Intl knows (UTC included). */
export function isValidTimezone(tz: string): boolean {
  if (tz.length === 0 || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** IR-359: hub-wide timezone, read by the power schedule. Default UTC. */
export const DEFAULT_HUB_TIMEZONE = "UTC";
export const hubTimezoneSchema = z.object({
  timezone: z.string().refine(isValidTimezone, { message: "unknown IANA timezone" }),
});
export type HubTimezone = z.infer<typeof hubTimezoneSchema>;

/* ── IR-360: daily power schedule ─────────────────────────────────────────── */

const hhmmRe = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Operator schedule (settings `power.schedule`). Off by default. */
export const powerScheduleSchema = z.object({
  enabled: z.boolean(),
  /** Daily shutdown time, `HH:MM` in the hub timezone. */
  shutdownAt: z.string().regex(hhmmRe),
  /** Daily power-on time (ACPI wake timer armed at shutdown); null = stay off. */
  wakeAt: z.string().regex(hhmmRe).nullable(),
  /** Sparks the schedule covers (the hub host is always left out). */
  nodeIds: z.array(z.string().uuid()).max(64),
});
export type PowerSchedule = z.infer<typeof powerScheduleSchema>;
export const DEFAULT_POWER_SCHEDULE: PowerSchedule = { enabled: false, shutdownAt: "23:00", wakeAt: "07:00", nodeIds: [] };

export const scheduleNodeStatusSchema = z.enum(["pending", "busy", "shutdown", "shutdown-no-wake", "offline", "skipped-busy", "failed"]);
export type ScheduleNodeStatus = z.infer<typeof scheduleNodeStatusSchema>;

/** Persisted run state (settings `power.schedule_state`): survives a hub restart. */
export const powerScheduleStateSchema = z.object({
  /** Hub-timezone date (`YYYY-MM-DD`) of the latest run; null = never ran. */
  runDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  startedAtMs: z.number().nullable(),
  nodes: z.record(
    z.string().uuid(),
    z.object({
      name: z.string(),
      status: scheduleNodeStatusSchema,
      atMs: z.number(),
      nextTryAtMs: z.number().nullable().default(null),
      wakeAtMs: z.number().nullable().default(null),
      error: z.string().max(500).nullable().default(null),
    }),
  ),
});
export type PowerScheduleState = z.infer<typeof powerScheduleStateSchema>;
export const EMPTY_SCHEDULE_STATE: PowerScheduleState = { runDate: null, startedAtMs: null, nodes: {} };

/** `HH:MM` → minutes since midnight. */
export function hhmmToMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return h! * 60 + m!;
}

/** The wall-clock date and minute of `ms` in `tz`. */
export function zonedClock(ms: number, tz: string): { date: string; minutes: number } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(new Date(ms))
      .map((p) => [p.type, p.value]),
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

/** Offset of `tz` from UTC at instant `ms`, in ms (local − UTC). */
function zoneOffsetMs(ms: number, tz: string): number {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" })
      .formatToParts(new Date(ms))
      .map((x) => [x.type, x.value]),
  );
  const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/**
 * The next instant after `nowMs` whose wall clock in `tz` reads `hhmm`.
 * DST-safe: the UTC instant is solved per candidate day from the zone offset
 * at that instant (a skipped spring-forward minute lands an hour later).
 */
export function nextOccurrenceMs(hhmm: string, nowMs: number, tz: string): number {
  const target = hhmmToMinutes(hhmm);
  const today = zonedClock(nowMs, tz).date;
  const [y, mo, d] = today.split("-").map(Number);
  for (let add = 0; add <= 2; add++) {
    const naive = Date.UTC(y!, mo! - 1, d! + add, Math.floor(target / 60), target % 60);
    let guess = naive - zoneOffsetMs(naive, tz);
    guess = naive - zoneOffsetMs(guess, tz);
    if (guess > nowMs) return guess;
  }
  return nowMs + 86_400_000; // unreachable for valid zones
}

/* ── IR-361: serving restore after a power cycle ──────────────────────────── */

/** Setups to start again once their nodes are back (settings `power.restore`). */
export const powerRestoreSchema = z.record(
  z.string().uuid(),
  z.object({
    name: z.string(),
    /** Head first, then workers: every node must have said hello since `recordedAtMs`. */
    nodeIds: z.array(z.string().uuid()).min(1).max(16),
    recordedAtMs: z.number(),
  }),
);
export type PowerRestore = z.infer<typeof powerRestoreSchema>;
