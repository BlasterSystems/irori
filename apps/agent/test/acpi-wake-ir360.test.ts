import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { armWakeTimer, hasTimedWake, type AcpiIo } from "../src/acpi-wake.js";

/** IR-360 (ADR-0030): the ACPI Time and Alarm Device AC wake timer. */

async function tadDir(caps: string | null): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "irori-tad-"));
  if (caps !== null) {
    await writeFile(join(dir, "caps"), `${caps}\n`);
    await writeFile(join(dir, "ac_alarm"), "0\n");
  }
  return dir;
}

describe("hasTimedWake", () => {
  it("is true on a Spark's TAD (caps 0xF7, AC wake bit set)", async () => {
    expect(hasTimedWake(await tadDir("0xF7"))).toBe(true);
  });
  it("is false without the AC wake bit, or without the device", async () => {
    expect(hasTimedWake(await tadDir("0xF6"))).toBe(false);
    expect(hasTimedWake(await tadDir(null))).toBe(false);
    expect(hasTimedWake("/nonexistent/ACPI000E:00")).toBe(false);
  });
});

describe("armWakeTimer", () => {
  function io(readBack: string, fail = false): AcpiIo & { writes: Array<[string, string]> } {
    const writes: Array<[string, string]> = [];
    return {
      writes,
      write: async (p, t) => {
        if (fail) throw new Error("EACCES");
        writes.push([p, t]);
      },
      read: async () => readBack,
    };
  }

  it("writes the seconds to ac_alarm and returns the armed value", async () => {
    const fake = io("28800\n");
    expect(await armWakeTimer(28_800, "/tad", fake)).toBe(28_800);
    expect(fake.writes).toEqual([["/tad/ac_alarm", "28800\n"]]);
  });

  it("throws when the timer reads back unarmed, so the caller stays up", async () => {
    await expect(armWakeTimer(600, "/tad", io("0\n"))).rejects.toThrow("did not arm");
  });

  it("throws when the write fails", async () => {
    await expect(armWakeTimer(600, "/tad", io("600", true))).rejects.toThrow("EACCES");
  });

  it("refuses a timer under a minute", async () => {
    await expect(armWakeTimer(30, "/tad", io("30"))).rejects.toThrow("refusing");
  });
});
