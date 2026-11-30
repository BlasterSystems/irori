import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  capturedHeroFromLive,
  capturedRangeLabel,
  capturedRefreshDue,
  capturedSubLabel,
  capturedTtftSub,
  capturedUsageRange,
  heroMetricsNote,
  heroWithCaptured,
  HERO_CAPTURED_WINDOW_S,
  type CapturedHero,
  type HeroData,
} from "../src/overview";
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

const FETCHED_AT = 1_796_000_000_000;

const CAPTURED: CapturedHero = {
  model: "deepseek-v4.1-flash",
  requests: 29,
  timedRequests: 27,
  windowSec: 60,
  fetchedAtMs: FETCHED_AT,
  decodeTpsPerStream: 101.7,
  decodeTpsTotal: 110.2,
  ttftP50Ms: 300,
  ttftP95Ms: 450.4,
};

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

describe("live response to hero figures (IR-324)", () => {
  it("carries both decode semantics, percentiles and the window", () => {
    const c = capturedHeroFromLive(
      {
        windowSec: 60,
        since: "2026-11-30T05:00:00.000Z",
        requests: 29,
        errors: 1,
        timedRequests: 27,
        ttftP50Ms: 300,
        ttftP95Ms: 450.4,
        decodeTpsPerStream: 101.7,
        decodeTpsTotal: 110.2,
        promptTokens: 1000,
        completionTokens: 200,
        cachedTokens: 400,
      },
      "deepseek-v4.1-flash",
      FETCHED_AT,
    );
    expect(c).toEqual(CAPTURED);
  });
});

describe("hero values from captured requests (IR-321/324)", () => {
  it("fills decode and TTFT p95 for an engine with no metrics", () => {
    const h = heroWithCaptured(NO_METRICS, CAPTURED);
    expect(h.decodeTps).toBe(110.2); // IR-327: the aggregate rate is primary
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
    expect(heroWithCaptured(NO_METRICS, { ...CAPTURED, requests: 0, decodeTpsPerStream: null, ttftP95Ms: null })).toBe(NO_METRICS);
  });

  it("ignores figures fetched for another model (the engine swapped models)", () => {
    expect(heroWithCaptured(NO_METRICS, { ...CAPTURED, model: "glm-5.3-flash" })).toBe(NO_METRICS);
  });

  it("does not claim captured values when the requests carry neither figure", () => {
    expect(heroWithCaptured(NO_METRICS, { ...CAPTURED, decodeTpsTotal: null, decodeTpsPerStream: null, ttftP95Ms: null })).toBe(NO_METRICS);
  });

  it("falls back to the per-stream mean when no aggregate exists", () => {
    const h = heroWithCaptured(NO_METRICS, { ...CAPTURED, decodeTpsTotal: null });
    expect(h.decodeTps).toBe(101.7);
  });

  it("fills what the requests carry when only one figure is known", () => {
    const h = heroWithCaptured(NO_METRICS, { ...CAPTURED, decodeTpsTotal: null, decodeTpsPerStream: null });
    expect([h.decodeTps, h.ttftP95Ms]).toEqual([null, 450.4]);
  });
});

describe("captured sub-labels (IR-324)", () => {
  it("names the window and the request count", () => {
    expect(capturedSubLabel(CAPTURED, FETCHED_AT + 5_000)).toBe("captured · 60 s · 29 req");
  });

  it("shows the age once the value is old enough to matter", () => {
    expect(capturedSubLabel(CAPTURED, FETCHED_AT + 20_000)).toBe("captured · 60 s · 29 req · 20 s ago");
  });

  it("shows both TTFT percentiles with the sample size", () => {
    expect(capturedTtftSub(CAPTURED)).toBe("p50 300 ms · p95 450 ms · n 27");
  });

  it("has no TTFT label without a sample", () => {
    expect(capturedTtftSub({ ...CAPTURED, ttftP50Ms: null, ttftP95Ms: null, timedRequests: 0 })).toBeNull();
  });

  it("throttles refreshes to one per window", () => {
    expect(capturedRefreshDue(1000, 2999)).toBe(false);
    expect(capturedRefreshDue(1000, 3000)).toBe(true);
  });
});

describe("no-metrics note with captured values (IR-321/324)", () => {
  it("names the source and the live window", () => {
    expect(heroMetricsNote({ stale: false, detected: true, engineMetrics: false, source: "captured" })).toBe(
      `no engine metrics · decode and TTFT from captured requests · ${HERO_CAPTURED_WINDOW_S} s window`,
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

describe("Overview wiring (IR-321/324)", () => {
  it("fetches the live window and names the token source in the chip", () => {
    expect(OVERVIEW_SRC).toContain("fetchUsageLive(");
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

  it("polls the live window and coalesces usage frames", () => {
    expect(OVERVIEW_SRC).toContain("setInterval(() => {");
    expect(OVERVIEW_SRC).toContain("capturedRefreshDue(lastCapturedFetchMs, Date.now())");
    expect(OVERVIEW_SRC).toContain("tilesFor(p)");
  });
});
