import { describe, expect, it, vi } from "vitest";
import type { HubStatusEvent } from "@irori/core";
import { createHubStatusTracker, startDbProbe } from "../src/hub-status.js";

function trackerWithEvents(version = "1.2.3", tag: string | null = "dev-1.2.3-1") {
  const events: HubStatusEvent[] = [];
  let clock = 100;
  const tracker = createHubStatusTracker({
    version,
    tag,
    now: () => (clock += 10),
    onTransition: (event) => events.push(event),
  });
  return { tracker, events };
}

describe("hub status tracker (IR-372)", () => {
  it("starts not-ready and emits no transition before a state change", () => {
    const { tracker, events } = trackerWithEvents();
    expect(tracker.snapshot()).toEqual({
      ready: false,
      phase: "starting",
      reason: null,
      attempt: 0,
      retryInMs: null,
      version: "1.2.3",
      tag: "dev-1.2.3-1",
    });
    expect(events).toEqual([]);
  });

  it("records migrating/retrying attempts and emits hub-status frames", () => {
    const { tracker, events } = trackerWithEvents();
    tracker.migrating(1);
    tracker.retrying(1, "database-unreachable", 2_000);
    tracker.migrating(2);
    tracker.retrying(2, "migration-failed", 4_000);
    tracker.ready();

    expect(tracker.snapshot()).toEqual({
      ready: true,
      phase: "ready",
      reason: null,
      attempt: 2,
      retryInMs: null,
      version: "1.2.3",
      tag: "dev-1.2.3-1",
    });
    expect(events.map((e) => [e.type, e.phase, e.reason, e.attempt, e.retryInMs])).toEqual([
      ["hub-status", "migrating", null, 1, null],
      ["hub-status", "retrying", "database-unreachable", 1, 2_000],
      ["hub-status", "migrating", null, 2, null],
      ["hub-status", "retrying", "migration-failed", 2, 4_000],
      ["hub-status", "ready", null, 2, null],
    ]);
    expect(events[0]).toMatchObject({ type: "hub-status", ready: false, serverTimeMs: 110, version: "1.2.3", tag: "dev-1.2.3-1" });
  });

  it("does not emit a duplicate transition for the same state", () => {
    const { tracker, events } = trackerWithEvents();
    tracker.noDatabase();
    tracker.noDatabase();
    expect(tracker.snapshot()).toMatchObject({ ready: false, phase: "no-database", reason: "no-database", attempt: 0, retryInMs: null });
    expect(events).toHaveLength(1);
  });

  it("models a post-boot outage and recovery", () => {
    const { tracker, events } = trackerWithEvents();
    tracker.migrating(1);
    tracker.ready();
    tracker.probeOutage(10_000);
    expect(tracker.snapshot()).toMatchObject({
      ready: false,
      phase: "retrying",
      reason: "database-unreachable",
      attempt: 0,
      retryInMs: 10_000,
    });
    tracker.ready();
    expect(tracker.snapshot()).toMatchObject({ ready: true, phase: "ready", reason: null, retryInMs: null });
    expect(events.map((e) => e.phase)).toEqual(["migrating", "ready", "retrying", "ready"]);
  });
});

describe("post-boot DB probe (IR-372)", () => {
  it("flips readiness on outage and recovery using the injected schedule", async () => {
    const { tracker, events } = trackerWithEvents();
    tracker.migrating(1);
    tracker.ready();
    let healthy = true;
    let tick: (() => void) | null = null;
    let stopped = false;
    const schedule = vi.fn((callback: () => void, _ms: number) => {
      tick = callback;
      return () => {
        stopped = true;
      };
    });
    const stop = startDbProbe({
      isHealthy: async () => healthy,
      tracker,
      intervalMs: 5_000,
      schedule,
    });
    expect(schedule).toHaveBeenCalledWith(expect.any(Function), 5_000);
    expect(tick).not.toBeNull();

    healthy = false;
    tick!();
    await vi.waitFor(() =>
      expect(tracker.snapshot()).toMatchObject({
        ready: false,
        phase: "retrying",
        reason: "database-unreachable",
        retryInMs: 5_000,
      }),
    );

    healthy = true;
    tick!();
    await vi.waitFor(() => expect(tracker.snapshot()).toMatchObject({ ready: true, phase: "ready", reason: null }));

    stop();
    expect(stopped).toBe(true);
    // A probe tick after stop must not change status.
    healthy = false;
    tick!();
    await Promise.resolve();
    expect(tracker.snapshot().ready).toBe(true);
    expect(events.filter((e) => e.phase === "retrying")).toHaveLength(1);
  });

  it("treats a rejected probe as unhealthy and ignores repeated outage ticks", async () => {
    const { tracker, events } = trackerWithEvents();
    tracker.migrating(1);
    tracker.ready();
    let tick: (() => void) | null = null;
    let calls = 0;
    const stop = startDbProbe({
      isHealthy: async () => {
        calls += 1;
        throw new Error("ECONNREFUSED");
      },
      tracker,
      schedule: (callback) => {
        tick = callback;
        return () => {};
      },
    });
    tick!();
    await vi.waitFor(() => expect(tracker.snapshot().ready).toBe(false));
    tick!();
    await vi.waitFor(() => expect(calls).toBe(2));
    expect(events.filter((e) => e.phase === "retrying")).toHaveLength(1);
    stop();
  });
});
