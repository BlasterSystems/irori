import { healthThresholdsSchema, seedThresholds, type HealthThresholds } from "@irori/core";

/**
 * IRI-069: UI threshold values come from the SERVER (the health rules are the
 * single source of truth). This module starts with the core seed values and is
 * overwritten by `GET /api/v1/health/thresholds` when the hub becomes ready
 * (IR-373 — never fetched while `/readyz` is not ready).
 */
export const thresholds: HealthThresholds = seedThresholds();

/** Load the server thresholds once the hub reports ready. */
export async function loadThresholds(): Promise<void> {
  const res = await fetch("/api/v1/health/thresholds", { headers: { accept: "application/json" } });
  if (!res.ok) return;
  const parsed = healthThresholdsSchema.safeParse(await res.json());
  if (parsed.success) setThresholds(parsed.data);
}

export function setThresholds(t: HealthThresholds): void {
  thresholds.tempWarnC = t.tempWarnC;
  thresholds.tempCriticalC = t.tempCriticalC;
  thresholds.diskWarnPct = t.diskWarnPct;
  thresholds.hubDiskWarnPct = t.hubDiskWarnPct;
  thresholds.dbUnavailable = t.dbUnavailable;
}
