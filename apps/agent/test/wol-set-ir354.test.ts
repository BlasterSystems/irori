import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { NetworkEntry } from "@irori/core";
import { createWolReader, persistMagic, udevRuleCovers, udevRuleFor, WOL_UDEV_RULE_PATH, type Exec } from "../src/wol.js";

/** IR-354: enable magic-packet Wake-on-LAN now and across reboots. */

const port: NetworkEntry = {
  iface: "enP7s7", rxBps: null, txBps: null, speedMbps: 1000, operState: "up", addrs: [], mac: "74:67:5f:78:8c:21",
  mtu: 1500, driver: "r8127", kind: "lan", cidrs: [], rdma: null, neighbors: [], rdmaRxBps: null, rdmaTxBps: null,
};

function ethtoolOut(wakeOn: string, supports = "pumbg"): string {
  return `Settings for enP7s7:\n\tSupports Wake-on: ${supports}\n\tWake-on: ${wakeOn}\n\tLink detected: yes\n`;
}

/** A fake node: ethtool state, an optional NM connection, recorded calls. */
function fakeNode(opts: { nm: boolean; supports?: string; failSet?: boolean }) {
  const state = { wakeOn: "d", nmWol: "default" };
  const calls: string[][] = [];
  const exec: Exec = async (file, args) => {
    calls.push([file, ...args]);
    if (file === "ethtool" && args[0] === "-s") {
      if (opts.failSet) throw new Error("Cannot set new wake-on-lan settings: Operation not supported");
      state.wakeOn = args[3]!;
      return "";
    }
    if (file === "ethtool") return ethtoolOut(state.wakeOn, opts.supports);
    if (!opts.nm) throw new Error("nmcli: not found");
    if (args[0] === "-g" && args[1] === "GENERAL.CONNECTION") return "Wired connection 3\n";
    if (args[0] === "connection" && args[1] === "modify") {
      state.nmWol = args[4]!;
      return "";
    }
    return `${state.nmWol}\n`;
  };
  return { state, calls, exec };
}

async function sysRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "irori-wolset-"));
  await mkdir(join(root, "class/net/enP7s7"), { recursive: true });
  return root;
}

describe("enable", () => {
  it("sets wake-on g and persists it through NetworkManager when NM manages the port", async () => {
    const node = fakeNode({ nm: true });
    const written: string[] = [];
    const reader = createWolReader({ exec: node.exec, sysRoot: await sysRoot(), readText: async () => null });
    reader.reading([port]);
    await reader.settle();
    const r = await reader.enable(async (p) => {
      written.push(p);
    });
    expect(r).toMatchObject({ ok: true, error: null, wol: { iface: "enP7s7", wakeOn: "g", persistent: true } });
    expect(node.calls).toContainEqual(["ethtool", "-s", "enP7s7", "wol", "g"]);
    expect(node.calls).toContainEqual(["nmcli", "connection", "modify", "Wired connection 3", "802-3-ethernet.wake-on-lan", "magic"]);
    expect(written).toEqual([]);
  });

  it("writes Irori's udev rule when NetworkManager does not manage the port", async () => {
    const node = fakeNode({ nm: false });
    const files = new Map<string, string>();
    const reader = createWolReader({ exec: node.exec, sysRoot: await sysRoot(), readText: async (p) => files.get(p) ?? null });
    reader.reading([port]);
    await reader.settle();
    const r = await reader.enable(async (p, text) => {
      files.set(p, text);
    });
    expect(r.ok).toBe(true);
    expect(r.wol?.persistent).toBe(true);
    expect(udevRuleCovers(files.get(WOL_UDEV_RULE_PATH)!, "74:67:5f:78:8c:21")).toBe(true);
  });

  it("refuses a port that cannot wake on a magic packet", async () => {
    const node = fakeNode({ nm: true, supports: "pumb" });
    const reader = createWolReader({ exec: node.exec, sysRoot: await sysRoot(), readText: async () => null });
    reader.reading([port]);
    await reader.settle();
    const r = await reader.enable(async () => {});
    expect(r.ok).toBe(false);
    expect(r.error).toContain("does not support magic-packet wake");
    expect(node.calls.some((c) => c[1] === "-s")).toBe(false);
  });

  it("reports an ethtool failure with the state read back", async () => {
    const node = fakeNode({ nm: true, failSet: true });
    const reader = createWolReader({ exec: node.exec, sysRoot: await sysRoot(), readText: async () => null });
    reader.reading([port]);
    await reader.settle();
    const r = await reader.enable(async () => {});
    expect(r.ok).toBe(false);
    expect(r.error).toContain("Operation not supported");
    expect(r.wol?.wakeOn).toBe("d");
  });

  it("fails cleanly before any snapshot gave it a port", async () => {
    const node = fakeNode({ nm: true });
    const reader = createWolReader({ exec: node.exec, sysRoot: await sysRoot(), readText: async () => null });
    const r = await reader.enable(async () => {});
    expect(r).toEqual({ ok: false, error: "no wired LAN port with a readable Wake-on-LAN state", wol: null });
  });
});

describe("udev rule", () => {
  it("matches the port by MAC and re-runs ethtool", () => {
    const rule = udevRuleFor("74:67:5f:78:8c:21");
    expect(rule).toContain('ATTR{address}=="74:67:5f:78:8c:21"');
    expect(rule).toContain('RUN+="/usr/sbin/ethtool -s $name wol g"');
  });

  it("persistMagic never writes the rule when NetworkManager owns the port", async () => {
    const node = fakeNode({ nm: true });
    let wrote = false;
    await persistMagic("enP7s7", "74:67:5f:78:8c:21", node.exec, async () => {
      wrote = true;
    });
    expect(wrote).toBe(false);
  });
});
