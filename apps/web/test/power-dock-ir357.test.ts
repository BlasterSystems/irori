import { afterEach, describe, expect, it, vi } from "vitest";
import type { HardwareSnapshot, NodeInfo, WolState } from "@irori/core";
import appSource from "../src/App.vue?raw";
import dockSource from "../src/components/PowerDock.vue?raw";
import { armFleetPower, busyReason, canEnable, confirmFleetPower, enableWol, notWakeReadyCount, outcomeLabel, wolReadiness } from "../src/power";
import type { JobLive } from "../src/jobs";
import type { LlmLiveEntry } from "../src/live";

/** IR-357: the top-bar Power button and panel. */

const ready: WolState = { iface: "enP7s7", mac: "74:67:5f:78:8c:21", supports: "pumbg", wakeOn: "g", persistent: true, sampledAtMs: 1 };

afterEach(() => vi.unstubAllGlobals());

describe("top bar", () => {
  it("puts Power immediately left of Transfers, labelled, with a warn badge", () => {
    const power = appSource.indexOf('aria-label="Open power"');
    const transfers = appSource.indexOf('aria-label="Open transfers"');
    expect(power).toBeGreaterThan(-1);
    expect(power).toBeLessThan(transfers);
    expect(appSource.slice(power, transfers)).toContain('class="countbub countbub--warn"');
    expect(appSource).toContain('<PowerDock v-if="powerOpen"');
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

describe("wake readiness", () => {
  it("classifies ports and never shows unknown as off", () => {
    expect(wolReadiness(ready)).toBe("ready");
    expect(wolReadiness({ ...ready, wakeOn: "d" })).toBe("off");
    expect(wolReadiness({ ...ready, persistent: false })).toBe("not-persistent");
    expect(wolReadiness({ ...ready, persistent: null })).toBe("not-persistent");
    expect(wolReadiness({ ...ready, supports: "pumb", wakeOn: "d" })).toBe("unsupported");
    expect(wolReadiness(null)).toBe("unknown");
    expect(wolReadiness(undefined)).toBe("unknown");
  });

  it("offers Enable only where the agent can fix it", () => {
    const off = { ...ready, wakeOn: "d" };
    expect(canEnable({ online: true, canSetWol: true, wol: off })).toBe(true);
    expect(canEnable({ online: true, canSetWol: false, wol: off })).toBe(false);
    expect(canEnable({ online: false, canSetWol: true, wol: off })).toBe(false);
    expect(canEnable({ online: true, canSetWol: true, wol: ready })).toBe(false);
    expect(canEnable({ online: true, canSetWol: true, wol: null })).toBe(false);
  });

  it("badges online enabled Sparks whose port is known and not ready", () => {
    const node = (id: string, over: Partial<NodeInfo> = {}) => ({ id, kind: "spark", enabled: true, online: true, ...over }) as NodeInfo;
    const snap = (wol: WolState | null) => ({ wol }) as unknown as HardwareSnapshot;
    const nodes = [node("a"), node("b"), node("c"), node("d", { online: false }), node("e", { kind: "nas" }), node("f")];
    const snaps = new Map([
      ["a", snap({ ...ready, wakeOn: "d" })],
      ["b", snap(ready)],
      ["c", snap(null)],
      ["d", snap({ ...ready, wakeOn: "d" })],
      ["e", snap({ ...ready, wakeOn: "d" })],
      ["f", snap({ ...ready, persistent: false })],
    ]);
    expect(notWakeReadyCount(nodes, snaps)).toBe(2);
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
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "the node's agent is too old to enable Wake-on-LAN — update the agent", code: "too-old" }), { status: 409 })));
    await expect(enableWol("a")).rejects.toThrow("too old to enable Wake-on-LAN");
  });
});
