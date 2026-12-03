import { afterEach, describe, expect, it, vi } from "vitest";
import appSource from "../src/App.vue?raw";
import dockSource from "../src/components/PowerDock.vue?raw";
import { armFleetPower, busyReason, confirmFleetPower, outcomeLabel } from "../src/power";
import type { JobLive } from "../src/jobs";
import type { LlmLiveEntry } from "../src/live";

/** IR-357: the top-bar Power button and panel. */

afterEach(() => vi.unstubAllGlobals());

describe("top bar", () => {
  it("puts Power immediately left of Transfers, labelled, with no badge (IR-369)", () => {
    const power = appSource.indexOf('aria-label="Open power"');
    const transfers = appSource.indexOf('aria-label="Open transfers"');
    expect(power).toBeGreaterThan(-1);
    expect(power).toBeLessThan(transfers);
    expect(appSource.slice(power, transfers)).not.toContain("countbub");
    expect(appSource).toContain('<PowerDock v-if="powerOpen"');
  });

  it("has no Wake-on-LAN section, keeps fleet actions, the schedule and excluded nodes (IR-369)", () => {
    expect(dockSource).not.toMatch(/Wake-on-LAN · RJ45|Enable on all|enableWol|wolReadiness/);
    for (const token of ["Fleet actions · Sparks", "Daily schedule · Sparks", 'v-for="n in excludedNodes"', "excludedText(n.reason)", "excludedText(n.excluded!)"]) {
      expect(dockSource).toContain(token);
    }
  });

  it("opens Power and Transfers in the same slot, one at a time", () => {
    expect(appSource).toContain('@click="powerOpen = true; transfersOpen = false"');
    expect(appSource).toContain('@click="transfersOpen = true; powerOpen = false"');
  });

  it("the dock is a labelled dialog with a keyboard-reachable close", () => {
    expect(dockSource).toContain('role="dialog" aria-label="Power"');
    expect(dockSource).toContain('aria-label="Close power panel"');
    expect(dockSource).toContain('role="alertdialog"');
  });
});

describe("busy warnings", () => {
  it("names a node serving requests, then one with a running job", () => {
    const llm = new Map<string, LlmLiveEntry>([["a", { ports: [{ inFlight: 1, requests: 0 }], updatedAt: "" } as unknown as LlmLiveEntry]]);
    const jobs = [{ nodeId: "b", status: "running", kind: "push" }] as unknown as JobLive[];
    expect(busyReason("a", llm, jobs)).toBe("serving requests");
    expect(busyReason("b", llm, jobs)).toBe("push job running");
    expect(busyReason("c", llm, jobs)).toBeNull();
  });

  it("labels each outcome", () => {
    expect(outcomeLabel("scheduled", "reboot")).toBe("restarting");
    expect(outcomeLabel("too-old", "reboot")).toBe("agent too old — skipped");
    expect(outcomeLabel("offline", "shutdown")).toBe("offline — skipped");
  });
});

describe("power API wrappers", () => {
  it("arms then confirms a fleet action against the same route", async () => {
    const calls: Array<[string, RequestInit]> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push([url, init]);
        const body = JSON.parse(String(init.body));
        return new Response(JSON.stringify(body.confirmToken ? { results: [{ id: "a", name: "dgx1", status: "scheduled", error: null }] } : { confirmToken: "t", nodes: [], excluded: [] }), { status: 200 });
      }),
    );
    const arm = await armFleetPower("reboot");
    const results = await confirmFleetPower("reboot", arm.confirmToken);
    expect(calls.map(([u]) => u)).toEqual(["/api/v1/fleet/power/reboot", "/api/v1/fleet/power/reboot"]);
    expect(JSON.parse(String(calls[1]![1].body)).confirmToken).toBe("t");
    expect(results[0]!.status).toBe("scheduled");
  });

  it("surfaces the hub's error message", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "no Sparks to act on" }), { status: 409 })));
    await expect(armFleetPower("shutdown")).rejects.toThrow("no Sparks to act on");
  });
});
