import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { heroChartSourceLine, peakSubLabel, rangeWindowLabel } from "../src/overview";

const OVERVIEW_SRC = readFileSync(new URL("../src/components/OverviewView.vue", import.meta.url), "utf8");

/** IR-335: the hero chart follows the menu range — the 2 s ring is the 30 m
 *  tier, probe buckets carry the longer ranges, captured stays the
 *  metrics-less fallback, and every tier names source and window. */

describe("rangeWindowLabel", () => {
  it("names every menu range as a window", () => {
    expect(rangeWindowLabel("30m")).toBe("last 30 m");
    expect(rangeWindowLabel("1h")).toBe("last 1 h");
    expect(rangeWindowLabel("4h")).toBe("last 4 h");
    expect(rangeWindowLabel("24h")).toBe("last 24 h");
    expect(rangeWindowLabel("7d")).toBe("last week");
    expect(rangeWindowLabel("30d")).toBe("last month");
  });
});

describe("heroChartSourceLine", () => {
  it("pins the ring tier to the 30 m engine window", () => {
    expect(heroChartSourceLine("live", "engine", "30m", "30m")).toBe("tok/s · last 30 m · engine · 2 s samples");
  });

  it("IR-341: names the ring's actual coverage when it is younger than the window", () => {
    expect(heroChartSourceLine("live", "engine", "30m", "30m", "last 6 m")).toBe("tok/s · last 6 m · engine · 2 s samples");
  });

  it("names probe buckets with their sample resolution", () => {
    expect(heroChartSourceLine("history", "engine", "1h", "minute")).toBe("tok/s · last 1 h · engine · 1 m samples");
    expect(heroChartSourceLine("history", "engine", "24h", "hour")).toBe("tok/s · last 24 h · engine · 1 h samples");
    expect(heroChartSourceLine("history", "engine", "30d", "hour")).toBe("tok/s · last month · engine · 1 h samples");
  });

  it("labels the captured fallback without a samples clause", () => {
    expect(heroChartSourceLine("history", "captured", "7d", "hour")).toBe("tok/s · last week · captured");
  });
});

describe("peakSubLabel", () => {
  it("speaks the 30 m ring tier", () => {
    expect(peakSubLabel("30m", 91.4)).toBe("peak 30 m 91");
  });
});

describe("wiring", () => {
  it("gates the ring tier on the 30m range and seeds 1800 s", () => {
    expect(OVERVIEW_SRC).toContain('if (range.value !== "30m") return out;');
    expect(OVERVIEW_SRC).toContain("fetchLlmRecent(nodeId, 1800)");
    expect(OVERVIEW_SRC).toContain('if (range.value === "30m") void seedLiveCharts();');
    expect(OVERVIEW_SRC).toContain("heroChartSourceLine(kind, entry.source, range.value, entry.granularity, entry.windowLabel)");
  });

  it("no longer pins the chart to a hardcoded 60 s", () => {
    expect(OVERVIEW_SRC).not.toContain("last 60 s");
    expect(OVERVIEW_SRC).not.toContain("newest - 60_000");
    expect(OVERVIEW_SRC).toContain("newest - 1_800_000");
  });
});
