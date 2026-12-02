import { describe, expect, it } from "vitest";
import { nextOccurrenceMs, prevOccurrenceMs, zonedClock } from "../src/power.js";

/** IR-360 (ADR-0030): wall-clock schedule times in the hub timezone. */

const at = (iso: string) => Date.parse(iso);
const iso = (ms: number) => new Date(ms).toISOString();

describe("nextOccurrenceMs", () => {
  it("finds the next wall-clock time, rolling to tomorrow", () => {
    expect(iso(nextOccurrenceMs("07:00", at("2026-12-02T22:00:00Z"), "UTC"))).toBe("2026-12-03T07:00:00.000Z");
    expect(iso(nextOccurrenceMs("23:00", at("2026-12-02T22:00:00Z"), "UTC"))).toBe("2026-12-02T23:00:00.000Z");
  });

  it("spans a spring-forward night (Lisbon: 07:00 WEST = 06:00Z)", () => {
    expect(iso(nextOccurrenceMs("07:00", at("2027-03-27T23:00:00Z"), "Europe/Lisbon"))).toBe("2027-03-28T06:00:00.000Z");
  });

  it("takes the first instant of an ambiguous fall-back time", () => {
    expect(iso(nextOccurrenceMs("01:30", at("2026-11-01T04:00:00Z"), "America/New_York"))).toBe("2026-11-01T05:30:00.000Z");
  });

  it("counts an ambiguous fall-back time once (review R4)", () => {
    // Between the two 01:30s of 2026-11-01 in New York, the next 01:30 is the next day's.
    expect(iso(nextOccurrenceMs("01:30", at("2026-11-01T05:45:00Z"), "America/New_York"))).toBe("2026-11-02T06:30:00.000Z");
  });

  it("puts a time skipped by spring-forward just after the gap, in every zone (review NIT 9)", () => {
    // New York 02:30 does not exist on 2026-03-08 → 03:30 EDT (07:30Z).
    const ny = nextOccurrenceMs("02:30", at("2026-03-08T05:00:00Z"), "America/New_York");
    expect(iso(ny)).toBe("2026-03-08T07:30:00.000Z");
    expect(zonedClock(ny, "America/New_York").minutes).toBe(3 * 60 + 30);
    // London 01:30 does not exist on 2026-03-29 → 02:30 BST (01:30Z).
    const lon = nextOccurrenceMs("01:30", at("2026-03-29T00:00:00Z"), "Europe/London");
    expect(zonedClock(lon, "Europe/London").minutes).toBe(2 * 60 + 30);
  });
});

describe("prevOccurrenceMs", () => {
  it("returns the latest occurrence at or before now, across midnight", () => {
    expect(iso(prevOccurrenceMs("23:00", at("2026-12-03T00:30:00Z"), "UTC"))).toBe("2026-12-02T23:00:00.000Z");
    expect(iso(prevOccurrenceMs("23:00", at("2026-12-02T23:00:00Z"), "UTC"))).toBe("2026-12-02T23:00:00.000Z");
    expect(iso(prevOccurrenceMs("23:00", at("2026-12-02T22:59:00Z"), "UTC"))).toBe("2026-12-01T23:00:00.000Z");
  });
});
