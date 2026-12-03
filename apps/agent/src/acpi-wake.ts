import { existsSync, readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * IR-360 (ADR-0030): the ACPI Time and Alarm Device's AC wake timer — the
 * power-on path that works on DGX Spark from full poweroff (IR-352). Writing
 * N to `ac_alarm` arms a wake N seconds from now; `ac_status` bit 1 reads back
 * "the timer woke the node".
 */

export const ACPI_TAD_DIR = "/sys/bus/platform/devices/ACPI000E:00";

/** `_GCP` bit 0: the device supports an AC wake timer. */
const CAP_AC_WAKE = 0x1;

/** Capability check (sync, for the hello): the timer file exists and AC wake is advertised. */
export function hasTimedWake(dir: string = ACPI_TAD_DIR): boolean {
  try {
    if (!existsSync(join(dir, "ac_alarm"))) return false;
    const caps = Number.parseInt(readFileSync(join(dir, "caps"), "utf8").trim(), 16);
    return Number.isFinite(caps) && (caps & CAP_AC_WAKE) !== 0;
  } catch {
    return false;
  }
}

export interface AcpiIo {
  write(path: string, text: string): Promise<void>;
  read(path: string): Promise<string>;
}

const realIo: AcpiIo = {
  write: (p, t) => writeFile(p, t),
  read: (p) => readFile(p, "utf8"),
};

/**
 * Arm the AC wake timer and read it back. Throws when the write fails or the
 * read-back shows no armed timer: the caller must then NOT power off, or the
 * node would stay down past its promised power-on.
 */
export async function armWakeTimer(seconds: number, dir: string = ACPI_TAD_DIR, io: AcpiIo = realIo): Promise<number> {
  if (!Number.isInteger(seconds) || seconds < 60) throw new Error(`refusing a wake timer of ${seconds} s`);
  await io.write(join(dir, "ac_alarm"), `${seconds}\n`);
  const armed = Number.parseInt((await io.read(join(dir, "ac_alarm"))).trim(), 10);
  if (!Number.isFinite(armed) || armed <= 0) throw new Error(`wake timer did not arm (read back "${armed}")`);
  return armed;
}
