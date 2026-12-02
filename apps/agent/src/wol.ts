import { execFile } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { NetworkEntry, WolState } from "@irori/core";

const execFileAsync = promisify(execFile);

/**
 * IR-353: Wake-on-LAN state of the node's RJ45 port. ethtool needs
 * CAP_NET_ADMIN to report `Wake-on`, which the root agent has (ADR 0003).
 * Read on a slow cadence: the mode only changes when someone sets it.
 */

/** Irori's own persistence rule for nodes whose port NetworkManager does not manage (IR-354). */
export const WOL_UDEV_RULE_PATH = "/etc/udev/rules.d/70-irori-wol.rules";

const WOL_REFRESH_MS = 5 * 60_000;
const MODE_RE = /^[pumbgsfd]*$/;

export type Exec = (file: string, args: string[]) => Promise<string>;

const defaultExec: Exec = async (file, args) => (await execFileAsync(file, args, { timeout: 5_000 })).stdout;

/** `Supports Wake-on` / `Wake-on` mode letters from `ethtool <iface>`; null when absent. */
export function parseEthtoolWol(stdout: string): { supports: string; wakeOn: string } | null {
  const supports = /^\s*Supports Wake-on:\s*(\S*)\s*$/m.exec(stdout)?.[1];
  const wakeOn = /^\s*Wake-on:\s*(\S*)\s*$/m.exec(stdout)?.[1];
  if (supports === undefined || wakeOn === undefined) return null;
  if (!MODE_RE.test(supports) || !MODE_RE.test(wakeOn)) return null;
  return { supports, wakeOn };
}

/**
 * The wired LAN port to wake through: a physical `lan` interface with a MAC
 * that is not wireless. Prefers one whose link is up, then the lowest name.
 */
export function pickRj45(entries: NetworkEntry[], isWireless: (iface: string) => boolean): NetworkEntry | null {
  const candidates = entries
    .filter((e) => e.kind === "lan" && e.mac !== null && !isWireless(e.iface))
    .sort((a, b) => Number(b.operState === "up") - Number(a.operState === "up") || a.iface.localeCompare(b.iface));
  return candidates[0] ?? null;
}

/** NetworkManager's `802-3-ethernet.wake-on-lan` value persists magic-packet wake. */
export function nmWolIsMagic(value: string): boolean {
  return value.split(/[\s,]+/).includes("magic");
}

/** Irori's udev rule names this MAC (written by IR-354's non-NM path). */
export function udevRuleCovers(ruleText: string, mac: string): boolean {
  return ruleText.toLowerCase().includes(`attr{address}=="${mac.toLowerCase()}"`) && /wol g/.test(ruleText);
}

/**
 * Is the magic-packet mode persistent across reboots? NetworkManager first
 * (when it manages the port), then Irori's udev rule. null = cannot tell.
 */
export async function readPersistence(iface: string, mac: string, exec: Exec, readText: (p: string) => Promise<string | null>): Promise<boolean | null> {
  let connection: string | null = null;
  try {
    connection = (await exec("nmcli", ["-g", "GENERAL.CONNECTION", "device", "show", iface])).trim() || null;
  } catch {
    connection = null; // nmcli absent or the device unknown to NM
  }
  if (connection !== null) {
    try {
      const value = await exec("nmcli", ["-g", "802-3-ethernet.wake-on-lan", "connection", "show", connection]);
      if (nmWolIsMagic(value.trim())) return true;
    } catch {
      return null;
    }
  }
  const rule = await readText(WOL_UDEV_RULE_PATH);
  if (rule !== null && udevRuleCovers(rule, mac)) return true;
  // Neither NetworkManager nor Irori's rule keeps magic-packet wake: a reboot loses it.
  return false;
}

export interface WolReaderDeps {
  exec?: Exec;
  sysRoot?: string;
  readText?: (p: string) => Promise<string | null>;
  now?: () => number;
}

/** Cached reader: returns the last reading at once and refreshes in the background. */
export function createWolReader(deps: WolReaderDeps = {}) {
  const exec = deps.exec ?? defaultExec;
  const sysRoot = deps.sysRoot ?? "/sys";
  const readText = deps.readText ?? ((p: string) => readFile(p, "utf8").catch(() => null));
  const now = deps.now ?? Date.now;
  let cache: WolState | null = null;
  let lastAttempt = Number.NEGATIVE_INFINITY;
  let inFlight: Promise<void> | null = null;
  const wireless = new Set<string>();

  async function refresh(entries: NetworkEntry[]): Promise<void> {
    for (const e of entries) {
      const isW = await access(join(sysRoot, "class/net", e.iface, "wireless")).then(() => true, () => false);
      if (isW) wireless.add(e.iface);
      else wireless.delete(e.iface);
    }
    const port = pickRj45(entries, (i) => wireless.has(i));
    if (port === null || port.mac === null) {
      cache = null;
      return;
    }
    let parsed: { supports: string; wakeOn: string } | null = null;
    try {
      parsed = parseEthtoolWol(await exec("ethtool", [port.iface]));
    } catch {
      parsed = null; // ethtool missing or the read failed: unknown, never "disabled"
    }
    if (parsed === null) {
      cache = null;
      return;
    }
    const persistent = await readPersistence(port.iface, port.mac, exec, readText);
    cache = { iface: port.iface, mac: port.mac, ...parsed, persistent, sampledAtMs: now() };
  }

  return {
    /** Last reading; kicks a refresh when it is older than five minutes. */
    reading(entries: NetworkEntry[]): WolState | null {
      if (inFlight === null && now() - lastAttempt >= WOL_REFRESH_MS) {
        lastAttempt = now();
        inFlight = refresh(entries).finally(() => {
          inFlight = null;
        });
      }
      return cache;
    },
    /** Re-read on the next call (after IR-354 changes the mode). */
    invalidate(): void {
      lastAttempt = Number.NEGATIVE_INFINITY;
    },
    /** Test hook: wait for the current refresh. */
    async settle(): Promise<void> {
      await inFlight;
    },
  };
}
