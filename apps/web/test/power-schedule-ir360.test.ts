import { afterEach, describe, expect, it, vi } from "vitest";
import type { SseEvent } from "@irori/core";
import dockSource from "../src/components/PowerDock.vue?raw";
import { feedLines } from "../src/overview";
import { fetchPowerSchedule, hubTime, putPowerSchedule, SCHEDULE_STATUS_TEXT } from "../src/power";

/** IR-360: the Power panel's daily schedule. */

afterEach(() => vi.unstubAllGlobals());

describe("schedule section", () => {
  it("edits shutdown and power-on times and the scheduled Sparks", () => {
    for (const token of ['id="schedShutdown"', 'id="schedWake"', 'type="time"', 'aria-label="Scheduled Sparks"', "Save schedule", "no power-on:", 'aria-label="Last scheduled run"']) {
      expect(dockSource).toContain(token);
    }
  });

  it("names every run status", () => {
    expect(Object.keys(SCHEDULE_STATUS_TEXT).sort()).toEqual(["busy", "failed", "offline", "pending", "removed", "shutdown", "shutdown-no-wake", "skipped-busy"]);
  });

  it("shows instants in the hub timezone", () => {
    expect(hubTime("2026-12-03T07:00:00Z", "Asia/Tokyo")).toBe("Thu 16:00");
    expect(hubTime("2026-12-03T07:00:00Z", "UTC")).toBe("Thu 07:00");
  });
});

describe("schedule wrappers", () => {
  it("reads and saves the schedule", async () => {
    const view = { schedule: { enabled: true, shutdownAt: "23:00", wakeAt: null, nodeIds: [] }, state: { runDate: null, startedAtMs: null, nodes: {} }, timezone: "UTC", next: null };
    const f = vi.fn(async () => new Response(JSON.stringify(view), { status: 200 }));
    vi.stubGlobal("fetch", f);
    expect((await fetchPowerSchedule()).timezone).toBe("UTC");
    await putPowerSchedule(view.schedule);
    const [url, init] = f.mock.calls[1] as unknown as [string, RequestInit];
    expect(url).toBe("/api/v1/power/schedule");
    expect(init.method).toBe("PUT");
  });

  it("surfaces a validation error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "pick at least one Spark before turning the schedule on" }), { status: 400 })));
    await expect(putPowerSchedule({ enabled: true, shutdownAt: "23:00", wakeAt: null, nodeIds: [] })).rejects.toThrow("pick at least one Spark");
  });
});

describe("event feed", () => {
  it("renders power decisions as feed lines", () => {
    const events = [{ type: "power", serverTimeMs: 1, nodeId: "11111111-1111-4111-8111-111111111111", kind: "schedule-busy", summary: "dgx1 · serving inference — scheduled shutdown retries every 5 min" }] as SseEvent[];
    expect(feedLines(events, () => "dgx1")).toEqual([{ t: 1, text: "power · dgx1 · serving inference — scheduled shutdown retries every 5 min" }]);
  });
});
