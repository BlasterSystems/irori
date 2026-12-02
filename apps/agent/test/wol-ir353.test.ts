import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { NetworkEntry } from "@irori/core";
import { createWolReader, nmWolIsMagic, parseEthtoolWol, pickRj45, readPersistence, udevRuleCovers, WOL_UDEV_RULE_PATH, type Exec } from "../src/wol.js";

/** IR-353: RJ45 Wake-on-LAN state — ethtool parse, port pick, persistence. */

// Captured from a DGX Spark (DGX OS 2026-01-26, Realtek r8127 on enP7s7).
const ETHTOOL_SPARK = `Settings for enP7s7:
\tSupported ports: [ TP ]
\tSupported link modes:   10baseT/Half 10baseT/Full
\t                        100baseT/Half 100baseT/Full
\t                        1000baseT/Full
\tSpeed: 1000Mb/s
\tDuplex: Full
\tPort: Twisted Pair
\tSupports Wake-on: pumbg
\tWake-on: g
\tLink detected: yes
`;

function entry(over: Partial<NetworkEntry>): NetworkEntry {
  return {
    iface: "eth0", rxBps: null, txBps: null, speedMbps: 1000, operState: "up", addrs: [], mac: "aa:bb:cc:dd:ee:01",
    mtu: 1500, driver: "r8127", kind: "lan", cidrs: [], rdma: null, neighbors: [], rdmaRxBps: null, rdmaTxBps: null,
    ...over,
  };
}

describe("parseEthtoolWol", () => {
  it("reads the supported and current modes from a Spark", () => {
    expect(parseEthtoolWol(ETHTOOL_SPARK)).toEqual({ supports: "pumbg", wakeOn: "g" });
  });

  it("reads a disabled port as d", () => {
    expect(parseEthtoolWol(ETHTOOL_SPARK.replace("Wake-on: g", "Wake-on: d"))).toEqual({ supports: "pumbg", wakeOn: "d" });
  });

  it("returns null when ethtool ran without the privilege to show Wake-on", () => {
    expect(parseEthtoolWol("Settings for enP7s7:\n\tSpeed: 1000Mb/s\n\tLink detected: yes\n")).toBeNull();
  });

  it("rejects mode strings that are not ethtool letters", () => {
    expect(parseEthtoolWol("\tSupports Wake-on: pumbg\n\tWake-on: <script>\n")).toBeNull();
  });
});

describe("pickRj45", () => {
  const spark = [
    entry({ iface: "enP7s7", mac: "74:67:5f:78:8c:21" }),
    entry({ iface: "wlP9s9", mac: "00:3c:b7:43:fc:d2", operState: "down", driver: "mt7925e" }),
    entry({ iface: "enp1s0f0np0", mac: "74:67:5f:78:8c:22", speedMbps: 200_000, driver: "mlx5_core", kind: "fabric" }),
    entry({ iface: "docker0", mac: "02:42:ac:11:00:01", kind: "virtual" }),
  ];

  it("picks the wired LAN port, never Wi-Fi, fabric or virtual", () => {
    expect(pickRj45(spark, (i) => i === "wlP9s9")?.iface).toBe("enP7s7");
  });

  it("prefers a port whose link is up", () => {
    const two = [entry({ iface: "eno1", operState: "down" }), entry({ iface: "eno2", mac: "aa:bb:cc:dd:ee:02" })];
    expect(pickRj45(two, () => false)?.iface).toBe("eno2");
  });

  it("returns null without a wired port", () => {
    expect(pickRj45([spark[1]!, spark[2]!], (i) => i === "wlP9s9")).toBeNull();
  });
});

describe("persistence", () => {
  it("treats NetworkManager magic as persistent", () => {
    expect(nmWolIsMagic("magic")).toBe(true);
    expect(nmWolIsMagic("magic, unicast")).toBe(true);
    expect(nmWolIsMagic("default")).toBe(false);
    expect(nmWolIsMagic("ignore")).toBe(false);
  });

  it("matches Irori's udev rule to the port MAC only", () => {
    const rule = 'ACTION=="add", SUBSYSTEM=="net", ATTR{address}=="74:67:5f:78:8c:21", RUN+="/usr/sbin/ethtool -s $name wol g"\n';
    expect(udevRuleCovers(rule, "74:67:5F:78:8C:21")).toBe(true);
    expect(udevRuleCovers(rule, "aa:bb:cc:dd:ee:ff")).toBe(false);
  });

  it("asks NetworkManager for the port's connection, then its wake-on-lan value", async () => {
    const calls: string[][] = [];
    const exec: Exec = async (_f, args) => {
      calls.push(args);
      return args.includes("GENERAL.CONNECTION") ? "Wired connection 3\n" : "magic\n";
    };
    expect(await readPersistence("enP7s7", "74:67:5f:78:8c:21", exec, async () => null)).toBe(true);
    expect(calls[1]).toEqual(["-g", "802-3-ethernet.wake-on-lan", "connection", "show", "Wired connection 3"]);
  });

  it("falls back to the udev rule when NetworkManager does not manage the port", async () => {
    const exec: Exec = async () => {
      throw new Error("nmcli: not found");
    };
    const rule = 'ATTR{address}=="74:67:5f:78:8c:21", RUN+="/usr/sbin/ethtool -s $name wol g"';
    const read = async (p: string) => (p === WOL_UDEV_RULE_PATH ? rule : null);
    expect(await readPersistence("enP7s7", "74:67:5f:78:8c:21", exec, read)).toBe(true);
    expect(await readPersistence("enP7s7", "74:67:5f:78:8c:21", exec, async () => null)).toBe(false);
  });

  it("reports not persistent when NetworkManager keeps the default", async () => {
    const exec: Exec = async (_f, args) => (args.includes("GENERAL.CONNECTION") ? "Wired connection 1\n" : "default\n");
    expect(await readPersistence("enP7s7", "74:67:5f:78:8c:21", exec, async () => null)).toBe(false);
  });
});

describe("createWolReader", () => {
  async function sys(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "irori-wol-"));
    await mkdir(join(root, "class/net/wlP9s9/wireless"), { recursive: true });
    return root;
  }
  const spark = [entry({ iface: "enP7s7", mac: "74:67:5f:78:8c:21" }), entry({ iface: "wlP9s9", mac: "00:3c:b7:43:fc:d2" })];

  it("reports the Spark port after the first background read", async () => {
    const exec: Exec = async (file, args) => {
      if (file === "ethtool") return ETHTOOL_SPARK;
      return args.includes("GENERAL.CONNECTION") ? "Wired connection 3" : "magic";
    };
    const reader = createWolReader({ exec, sysRoot: await sys(), readText: async () => null, now: () => 1_000 });
    expect(reader.reading(spark)).toBeNull();
    await reader.settle();
    expect(reader.reading(spark)).toEqual({ iface: "enP7s7", mac: "74:67:5f:78:8c:21", supports: "pumbg", wakeOn: "g", persistent: true, sampledAtMs: 1_000 });
  });

  it("reports unknown (null), not disabled, when ethtool is missing", async () => {
    const exec: Exec = async () => {
      throw Object.assign(new Error("spawn ethtool ENOENT"), { code: "ENOENT" });
    };
    const reader = createWolReader({ exec, sysRoot: await sys(), readText: async () => null });
    reader.reading(spark);
    await reader.settle();
    expect(reader.reading(spark)).toBeNull();
  });

  it("re-reads only after five minutes or an invalidate", async () => {
    let t = 0;
    let reads = 0;
    const exec: Exec = async (file) => {
      if (file === "ethtool") reads += 1;
      return file === "ethtool" ? ETHTOOL_SPARK : "";
    };
    const reader = createWolReader({ exec, sysRoot: await sys(), readText: async () => null, now: () => t });
    reader.reading(spark);
    await reader.settle();
    t = 60_000;
    reader.reading(spark);
    await reader.settle();
    expect(reads).toBe(1);
    reader.invalidate();
    reader.reading(spark);
    await reader.settle();
    expect(reads).toBe(2);
  });
});
