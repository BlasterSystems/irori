import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { capturedRangeLabel, capturedUsageRange, heroMetricsNote, heroWithCaptured, type HeroData } from "../src/overview";
import { capturedTokenTotals, overviewTokenTiles, pickTokenSource } from "../src/tokens-data";

const OVERVIEW_SRC = readFileSync(new URL("../src/components/OverviewView.vue", import.meta.url), "utf8");

const NO_METRICS: HeroData = {
  port: 8081,
  backend: "vllm",
  model: "deepseek-v4.1-flash",
  decodeTps: null,
  prefillTps: null,
  queueRunning: null,
  queueWaiting: null,
  kvCachePct: null,
  ttftP95Ms: null,
  e2eP95Ms: null,
  itlP95Ms: null,
  cacheHitPct: null,
};

// The 2026-11-29 22:00-23:00 hub reading for the DeepSeek setup.
const CAPTURED = { model: "deepseek-v4.1-flash", requests: 29, decodeTps: 101.7, ttftP95Ms: 450.4 };

describe("captured usage range (IR-321)", () => {
  it("maps every Overview range to the narrowest usage range that covers it", () => {
    expect(capturedUsageRange("30m")).toBe("1h");
    expect(capturedUsageRange("1h")).toBe("1h");
    expect(capturedUsageRange("4h")).toBe("24h");
    expect(capturedUsageRange("24h")).toBe("24h");
    expect(capturedUsageRange("7d")).toBe("7d");
    expect(capturedUsageRange("30d")).toBe("30d");
  });

  it("labels the window actually used", () => {
    expect(capturedRangeLabel("1h")).toBe("1h");
    expect(capturedRangeLabel("24h")).toBe("24h");
    expect(capturedRangeLabel("7d")).toBe("week");
    expect(capturedRangeLabel("30d")).toBe("month");
  });
});

describe("hero values from captured requests (IR-321)", () => {
  it("fills decode and TTFT p95 for an engine with no metrics", () => {
    const h = heroWithCaptured(NO_METRICS, CAPTURED);
    expect(h.decodeTps).toBe(101.7);
    expect(h.ttftP95Ms).toBe(450.4);
  });

  it("leaves queue, KV cache and prefill empty", () => {
    const h = heroWithCaptured(NO_METRICS, CAPTURED);
    expect([h.queueRunning, h.queueWaiting, h.kvCachePct, h.prefillTps]).toEqual([null, null, null, null]);
  });

  it("never mixes captured values into an engine that reports metrics", () => {
    const withMetrics = { ...NO_METRICS, queueRunning: 0 };
    expect(heroWithCaptured(withMetrics, CAPTURED)).toBe(withMetrics);
  });

  it("is a no-op without captured requests", () => {
    expect(heroWithCaptured(NO_METRICS, null)).toBe(NO_METRICS);
    expect(heroWithCaptured(NO_METRICS, { ...CAPTURED, requests: 0, decodeTps: null, ttftP95Ms: null })).toBe(NO_METRICS);
  });

  it("ignores figures fetched for another model (the engine swapped models)", () => {
    expect(heroWithCaptured(NO_METRICS, { ...CAPTURED, model: "glm-5.3-flash" })).toBe(NO_METRICS);
  });

  it("does not claim captured values when the requests carry neither figure", () => {
    expect(heroWithCaptured(NO_METRICS, { ...CAPTURED, decodeTps: null, ttftP95Ms: null })).toBe(NO_METRICS);
  });

  it("fills what the requests carry when only one figure is known", () => {
    const h = heroWithCaptured(NO_METRICS, { ...CAPTURED, decodeTps: null });
    expect([h.decodeTps, h.ttftP95Ms]).toEqual([null, 450.4]);
  });
});

describe("no-metrics note with captured values (IR-321)", () => {
  it("names the source when captured values fill the card", () => {
    expect(heroMetricsNote({ stale: false, detected: true, engineMetrics: false, captured: true })).toBe(
      "no engine metrics · decode and TTFT p95 from captured requests, last 1h",
    );
  });
});

describe("token stats source (IR-321)", () => {
  const ledger = { total: 120, generated: 20, prompt: 100, cached: 40 };
  const captured = capturedTokenTotals({ requests: 29, promptTokens: 2_075_788, completionTokens: 23_546, cachedTokens: 2_048_608 });

  it("turns captured kpis into totals, prompt plus generated", () => {
    expect(captured).toEqual({ total: 2_099_334, generated: 23_546, prompt: 2_075_788, cached: 2_048_608 });
  });

  it("has no captured totals without requests", () => {
    expect(capturedTokenTotals({ requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0 })).toBeNull();
  });

  it("keeps the ledger whenever it has tokens, so nothing is counted twice", () => {
    expect(pickTokenSource(ledger, captured)).toBe("ledger");
  });

  it("falls back to captured when the ledger is missing or empty", () => {
    expect(pickTokenSource(null, captured)).toBe("captured");
    expect(pickTokenSource({ total: 0, generated: 0, prompt: 0, cached: 0 }, captured)).toBe("captured");
  });

  it("stays on the ledger when nothing was captured either", () => {
    expect(pickTokenSource(null, null)).toBe("ledger");
  });

  it("renders the captured totals in the existing tiles, without deltas", () => {
    const tiles = overviewTokenTiles(captured, null, null, null);
    expect(tiles.find((t) => t.label === "Generated")?.value).toBe("23.5k");
    expect(tiles.every((t) => t.deltaPct === null && t.deltaPts === null)).toBe(true);
  });
});

describe("Overview wiring (IR-321)", () => {
  it("fetches captured usage and names the token source in the chip", () => {
    expect(OVERVIEW_SRC).toContain("fetchUsageOverview(");
    expect(OVERVIEW_SRC).toContain("heroWithCaptured(");
    expect(OVERVIEW_SRC).toContain("pickTokenSource(");
    expect(OVERVIEW_SRC).toContain("captured · proxy requests");
  });

  it("shows captured totals only for the range they were fetched for", () => {
    expect(OVERVIEW_SRC).toContain("capturedTokenFetch.value.range === capturedTokenRange.value");
  });

  it("lets only the newest captured-hero refresh write its result", () => {
    expect(OVERVIEW_SRC).toContain("if (seq === capturedHeroSeq) capturedHeroes.value = next;");
  });
});
