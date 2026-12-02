import { eq } from "drizzle-orm";
import { settings } from "@irori/db";
import type { Db } from "@irori/db";
import { DEFAULT_HUB_TIMEZONE, hubTimezoneSchema, reportedWolSchema, type HubTimezone, type ReportedWol } from "@irori/core";

/**
 * IR-351: power-lifecycle state kept in the settings table (key/jsonb rows,
 * no migration). Each key is validated on read; a malformed row reads as its
 * default so one bad write cannot wedge the scheduler or the wake route.
 */

export const REPORTED_WOL_KEY = "power.reported_wol";
export const HUB_TIMEZONE_KEY = "hub.timezone";

export { reportedWolSchema };

/** IR-359: the hub timezone setting (UTC when unset). */
export function hubTimezoneSetting(db: Db): JsonSetting<HubTimezone> {
  return jsonSetting(db, HUB_TIMEZONE_KEY, hubTimezoneSchema, () => ({ timezone: DEFAULT_HUB_TIMEZONE }));
}

/** The parse surface jsonSetting needs (any zod schema satisfies it). */
export interface Parser<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
  parse(value: unknown): T;
}

export interface JsonSetting<T> {
  get(): Promise<T>;
  set(value: T): Promise<void>;
}

/** A typed settings row: `fallback` when absent or invalid. */
export function jsonSetting<T>(db: Db, key: string, schema: Parser<T>, fallback: () => T): JsonSetting<T> {
  return {
    async get() {
      const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, key));
      if (row === undefined) return fallback();
      const parsed = schema.safeParse(row.value);
      return parsed.success ? parsed.data : fallback();
    },
    async set(value) {
      const checked = schema.parse(value);
      await db
        .insert(settings)
        .values({ key, value: checked as unknown as Record<string, unknown> })
        .onConflictDoUpdate({ target: settings.key, set: { value: checked as unknown as Record<string, unknown>, updatedAt: new Date() } });
    },
  };
}

export interface ReportedWolService {
  /** Last reported RJ45 MAC for a node, or null. */
  macFor(nodeId: string): Promise<string | null>;
  /** Record a node's reported port; writes only when it changed. */
  note(nodeId: string, iface: string, mac: string): Promise<void>;
}

export function createReportedWolService(store: JsonSetting<ReportedWol>): ReportedWolService {
  let cache: ReportedWol | null = null;
  async function load(): Promise<ReportedWol> {
    cache ??= await store.get();
    return cache;
  }
  return {
    async macFor(nodeId) {
      return (await load())[nodeId]?.mac ?? null;
    },
    async note(nodeId, iface, mac) {
      const current = await load();
      const prev = current[nodeId];
      if (prev !== undefined && prev.mac === mac && prev.iface === iface) return;
      const next = { ...current, [nodeId]: { iface, mac } };
      await store.set(next);
      cache = next;
    },
  };
}
