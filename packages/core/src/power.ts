import { z } from "zod";

/**
 * IR-351: fleet power lifecycle — shapes shared by the hub, the agent and the
 * web. Kept in core so every side validates the same contract.
 */

const macRe = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/;

/** IR-353: last RJ45 MAC each node's agent reported (settings row), kept across hub restarts. */
export const reportedWolSchema = z.record(z.string().uuid(), z.object({ iface: z.string().min(1).max(15), mac: z.string().regex(macRe) }));
export type ReportedWol = z.infer<typeof reportedWolSchema>;
