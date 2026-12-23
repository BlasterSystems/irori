import type { HubStatusReason } from "@irori/core";
import type { HubStatusTracker } from "./hub-status.js";
import { isDatabaseConnectivityError } from "./db-errors.js";

/**
 * IR-372: boot migration retry loop with store-independent status recording.
 * Kept separate from index.ts so attempts/backoff/classification are unit
 * testable without starting a server.
 */
export interface MigrateWithBackoffOptions {
  migrate: () => Promise<void>;
  tracker: HubStatusTracker;
  minDelayMs: number;
  maxDelayMs: number;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
}

/** Only connectivity failures are "database unreachable"; SQL/schema fail as migration errors. */
export function classifyMigrationError(err: unknown): HubStatusReason {
  return isDatabaseConnectivityError(err) ? "database-unreachable" : "migration-failed";
}

/**
 * Retries `migrate` forever with exponential backoff (capped), updating the
 * tracker before each attempt and after each failure. Returns after a
 * successful migration; the caller marks ready only once all boot wiring is
 * complete.
 */
export async function migrateWithBackoff(opts: MigrateWithBackoffOptions): Promise<number> {
  const sleep =
    opts.sleep ??
    ((ms: number) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, ms);
      return promise;
    });
  let delay = opts.minDelayMs;
  let attempt = 0;

  for (;;) {
    attempt += 1;
    opts.tracker.migrating(attempt);
    try {
      await opts.migrate();
      return attempt;
    } catch (err) {
      const reason = classifyMigrationError(err);
      const message = err instanceof Error ? err.message : String(err);
      opts.log?.(`migrate failed (${message}) — retrying in ${Math.round(delay / 1000)}s`);
      opts.tracker.retrying(attempt, reason, delay);
      await sleep(delay);
      delay = Math.min(delay * 2, opts.maxDelayMs);
    }
  }
}
