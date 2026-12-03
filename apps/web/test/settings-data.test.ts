import { describe, expect, it } from "vitest";
import { parsePrice, parseSettingsSection, parseTokenPrice, settingsHash } from "../src/settings-data";

describe("settings routes", () => {
  it("parses every section and defaults to the hub", () => {
    expect(parseSettingsSection("#/settings")).toBe("hub");
    expect(parseSettingsSection("#/settings/")).toBe("hub");
    expect(parseSettingsSection("#/settings/hub")).toBe("hub");
    expect(parseSettingsSection("#/settings/cadence")).toBe("cadence");
    expect(parseSettingsSection("#/settings/timezone")).toBe("timezone");
    expect(parseSettingsSection("#/settings/costs")).toBe("costs");
    expect(parseSettingsSection("#/settings/webhooks")).toBe("webhooks");
    expect(parseSettingsSection("#/settings/unknown")).toBe("hub");
    expect(parseSettingsSection("#/settings?tab=costs")).toBe("hub");
    expect(parseSettingsSection("#/models")).toBe("hub");
  });

  it("round-trips the canonical hash", () => {
    for (const section of ["hub", "cadence", "timezone", "costs", "webhooks"] as const) {
      expect(parseSettingsSection(settingsHash(section))).toBe(section);
    }
  });
});

describe("parsePrice", () => {
  it("rejects empty, non-numeric, and boundary values", () => {
    expect(parsePrice("", 0, 100)).toBeNull();
    expect(parsePrice("abc", 0, 100)).toBeNull();
    expect(parsePrice("0", 0, 100)).toBeNull(); // exclusive minimum, like the old modal
    expect(parsePrice("100", 0, 100)).toBe(100);
    expect(parsePrice("100.01", 0, 100)).toBeNull();
  });

  it("accepts zero token prices but rejects negatives and blanks", () => {
    expect(parseTokenPrice("0")).toBe(0);
    expect(parseTokenPrice("0.001")).toBe(0.001);
    expect(parseTokenPrice("1000")).toBe(1000);
    expect(parseTokenPrice("-0.5")).toBeNull();
    expect(parseTokenPrice("")).toBeNull();
    expect(parseTokenPrice("   ")).toBeNull();
    expect(parseTokenPrice("1000.01")).toBeNull();
  });
});
