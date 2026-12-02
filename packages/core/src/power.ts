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
