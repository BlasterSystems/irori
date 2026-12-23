import { describe, expect, it } from "vitest";
import type { HubStatusEvent } from "@irori/core";
import { classifyMigrationError, migrateWithBackoff } from "../src/boot-migrations.js";
import { createHubStatusTracker } from "../src/hub-status.js";

function coded(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

describe("migrateWithBackoff (IR-372)", () => {
  it("records the successful first attempt and leaves ready for boot wiring", async () => {
    const events: HubStatusEvent[] = [];
    const tracker = createHubStatusTracker({ version: "test", tag: null, onTransition: (e) => events.push(e) });
    const attempts: number[] = [];
    const result = await migrateWithBackoff({
      migrate: async () => {
        attempts.push(1);
      },
      tracker,
      minDelayMs: 2_000,
      maxDelayMs: 30_000,
      sleep: async () => {
        throw new Error("no sleep expected");
      },
    });
    expect(result).toBe(1);
    expect(attempts).toEqual([1]);
    expect(tracker.snapshot()).toMatchObject({ ready: false, phase: "migrating", attempt: 1, reason: null, retryInMs: null });
    expect(events.map((e) => e.phase)).toEqual(["migrating"]);

    tracker.ready();
    expect(tracker.snapshot()).toMatchObject({ ready: true, phase: "ready", attempt: 1 });
  });

  it("retries with capped backoff and classifies connectivity vs migration failures", async () => {
    const events: HubStatusEvent[] = [];
    const tracker = createHubStatusTracker({ version: "test", tag: null, onTransition: (e) => events.push(e) });
    const sleeps: number[] = [];
    const logs: string[] = [];
    const failures = [
      coded("connect ECONNREFUSED 10.0.0.1:5432", "ECONNREFUSED"),
      new Error("duplicate table", { cause: coded("already exists", "42P07") }),
      null,
    ];
    let calls = 0;
    const result = await migrateWithBackoff({
      migrate: async () => {
        const failure = failures[calls];
        calls += 1;
        if (failure !== null && failure !== undefined) throw failure;
      },
      tracker,
      minDelayMs: 2_000,
      maxDelayMs: 5_000,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      log: (message) => logs.push(message),
    });

    expect(result).toBe(3);
    expect(sleeps).toEqual([2_000, 4_000]);
    expect(logs).toEqual([
      "migrate failed (connect ECONNREFUSED 10.0.0.1:5432) — retrying in 2s",
      "migrate failed (duplicate table) — retrying in 4s",
    ]);
    expect(events.map((e) => [e.phase, e.reason, e.attempt, e.retryInMs])).toEqual([
      ["migrating", null, 1, null],
      ["retrying", "database-unreachable", 1, 2_000],
      ["migrating", null, 2, null],
      ["retrying", "migration-failed", 2, 4_000],
      ["migrating", null, 3, null],
    ]);
    expect(classifyMigrationError(coded("down", "08006"))).toBe("database-unreachable");
    expect(classifyMigrationError(coded("bad schema", "42703"))).toBe("migration-failed");
  });

  it("caps the retry delay at maxDelayMs", async () => {
    const tracker = createHubStatusTracker({ version: "test", tag: null });
    const sleeps: number[] = [];
    let calls = 0;
    await migrateWithBackoff({
      migrate: async () => {
        calls += 1;
        if (calls <= 4) throw new Error("still broken");
      },
      tracker,
      minDelayMs: 2_000,
      maxDelayMs: 5_000,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(sleeps).toEqual([2_000, 4_000, 5_000, 5_000]);
    expect(tracker.snapshot()).toMatchObject({ phase: "migrating", attempt: 5 });
  });
});
