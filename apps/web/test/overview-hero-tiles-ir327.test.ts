import { describe, expect, it } from "vitest";
import { heroMetricsNote, heroTiles, peakSubLabel, type CapturedHero, type HeroData, type HeroTilesInput } from "../src/overview";
import type { LlmLivePort } from "@irori/core";

/** IR-327: one source per hero tile, with the source and window named. */

const ENGINE_HERO: HeroData = {
  port: 8081,
  backend: "vllm",
  model: "glm",
  decodeTps: 65,
  prefillTps: 900,
  queueRunning: 2,
  queueWaiting: 1,
  kvCachePct: 32,
  ttftP95Ms: 80,
  e2eP95Ms: 900,
  itlP95Ms: 20,
  cacheHitPct: 40,
};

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

const NOW = 1_796_000_000_000;

const LIVE: LlmLivePort = {
  port: 8081,
  host: "127.0.0.1",
  windowSec: 60,
  inFlight: 3,
  requests: 9,
  errors: 1,
  timedRequests: 9,
  decodeRequests: 8,
  prefillRequests: 2,
  decodeTpsPerStream: 52.3,
  decodeTpsTotal: 148.9,
  ttftP50Ms: 400,
  ttftP95Ms: 900,
  prefillTps: 8360,
};

const CAPTURED: CapturedHero = {
  model: "deepseek-v4.1-flash",
  requests: 29,
  timedRequests: 27,
  windowSec: 60,
  fetchedAtMs: NOW - 5_000,
  decodeTpsPerStream: 101.7,
  decodeTpsTotal: 110.2,
  ttftP50Ms: 300,
  ttftP95Ms: 450.4,
};

function tiles(overrides: Partial<HeroTilesInput>): ReturnType<typeof heroTiles> {
  return heroTiles({ hero: NO_METRICS, engineMetrics: false, live: null, captured: null, peak: null, nowMs: NOW, ...overrides });
}

describe("hero tile sources (IR-327)", () => {
  it("engine metrics win over live and captured", () => {
    const t = tiles({ hero: ENGINE_HERO, engineMetrics: true, live: LIVE, captured: CAPTURED, peak: { granularity: "hour", peak: 168 } });
    expect(t.source).toBe("engine");
    expect(t.decode).toBe(65);
    expect(t.decodeSub).toBe("peak 168 tok/s · 1h");
    expect(t.queue).toBe("2");
    expect(t.queueSub).toBe("1 waiting");
    expect(t.kvPct).toBe(32);
    expect(t.ttftSub).toBe("E2E 900 ms");
    expect(t.showItl).toBe(true);
    expect(t.latencyLabel).toBe("ITL p95");
    expect(t.prefillSub).toBe("cache hit 40%");
  });

  it("labels a summary-only TTFT as mean and the gate queue", () => {
    const t = tiles({
      hero: {
        ...ENGINE_HERO,
        ttftP95Ms: null,
        e2eP95Ms: null,
        ttftMeanMs: 24430,
        queueSource: "gate",
        queueWaitMs: 490,
      },
      engineMetrics: true,
    });
    expect(t.ttft).toBe(24430);
    expect(t.ttftLabel).toBe("TTFT mean");
    expect(t.ttftSub).toBe("mean · engine");
    expect(t.queueSub).toBe("1 waiting · gate · wait 490 ms");
    expect(t.showTtft).toBe(true);
  });

  it("names a 30 m peak without calling it an hour", () => {
    expect(peakSubLabel("30m", 168)).toBe("peak 168 tok/s · 30m");
  });

  it("the live block drives the tiles with aggregate primary", () => {
    const t = tiles({ live: LIVE });
    expect(t.source).toBe("live");
    expect(t.decode).toBe(148.9);
    expect(t.decodeSub).toBe("3 in flight · 52 per stream");
    expect(t.queue).toBe("3");
    expect(t.queueSub).toBe("in flight");
    expect(t.prefill).toBe(8360);
    expect(t.prefillSub).toBe("est · 2 req");
    expect(t.ttft).toBe(900);
    expect(t.ttftSub).toBe("p50 400 ms · p95 900 ms · n 9");
    expect(t.kvPct).toBeNull();
    expect(t.showItl).toBe(false);
    expect(t.prefillBusy).toBe(true);
    expect(t.latencyLabel).toBe("ITL");
  });

  it("an idle proxy block is not a source — the card stays '—'", () => {
    const idle: LlmLivePort = { ...LIVE, inFlight: 0, requests: 0, decodeTpsTotal: null, ttftP95Ms: null, prefillTps: null };
    const t = tiles({ live: idle, captured: CAPTURED });
    expect(t.source).toBe("captured");
  });

  it("captured history is the fallback with the aggregate primary", () => {
    const t = tiles({ hero: { ...NO_METRICS, decodeTps: 110.2, ttftP95Ms: 450.4 }, captured: CAPTURED });
    expect(t.source).toBe("captured");
    expect(t.decode).toBe(110.2);
    expect(t.decodeSub).toBe("captured · 60 s · 29 req");
    expect(t.ttft).toBe(450.4);
    expect(t.ttftSub).toBe("p50 300 ms · p95 450 ms · n 27");
    expect(t.queue).toBeNull();
    expect(t.prefill).toBeNull();
    expect(t.prefillBusy).toBe(true);
  });

  it("no data at all renders '—' everywhere", () => {
    const t = tiles({});
    expect(t.source).toBe("none");
    expect([t.decode, t.prefill, t.queue, t.kvPct, t.ttft]).toEqual([null, null, null, null, null]);
    expect(t.showTtft).toBe(false);
    expect(t.showItl).toBe(false);
    expect(t.prefillBusy).toBe(false);
    expect(t.latencyLabel).toBe("ITL");
  });

  it("IR-350: capacity renders running / slots and free slots in the sub-label", () => {
    const t = tiles({ hero: { ...ENGINE_HERO, queueRunning: 3, queueWaiting: 1, queueCapacity: 8 }, engineMetrics: true });
    expect(t.queue).toBe("3 / 8");
    expect(t.queueSub).toBe("1 waiting · 5 slots free");
  });

  it("IR-350: without capacity the value is the bare running count", () => {
    const t = tiles({ hero: { ...ENGINE_HERO, queueRunning: 3, queueWaiting: 0 }, engineMetrics: true });
    expect(t.queue).toBe("3");
    expect(t.queueSub).toBe("running");
  });

  it("IR-349: a summary-only engine surfaces TPOT mean, never p95 under a mean label", () => {
    const t = tiles({ hero: { ...ENGINE_HERO, itlP95Ms: null, tpotMeanMs: 43.4 }, engineMetrics: true });
    expect(t.showItl).toBe(true);
    expect(t.itl).toBe(43.4);
    expect(t.latencyLabel).toBe("TPOT mean");
  });

  it("IR-349: no per-token latency hides the tile", () => {
    const t = tiles({ hero: { ...ENGINE_HERO, itlP95Ms: null, tpotMeanMs: null }, engineMetrics: true });
    expect(t.showItl).toBe(false);
  });

  it("IR-346: busy with no prefill rate is a working state", () => {
    const t = tiles({ hero: { ...NO_METRICS, queueRunning: 2 }, engineMetrics: true });
    expect(t.prefill).toBeNull();
    expect(t.prefillBusy).toBe(true);
  });

  it("IR-346: an idle engine without a prefill rate is not busy", () => {
    const t = tiles({ hero: { ...NO_METRICS, queueRunning: 0 }, engineMetrics: true });
    expect(t.prefillBusy).toBe(false);
  });

  it("IR-345: null KV and null queue leave their tiles empty of data", () => {
    const t = tiles({ hero: { ...ENGINE_HERO, kvCachePct: null, queueRunning: null, queueWaiting: null }, engineMetrics: true });
    expect(t.kvPct).toBeNull();
    expect(t.queue).toBeNull();
  });

  it("IR-344: a waiting-only reading hides the queue tile", () => {
    const t = tiles({ hero: { ...ENGINE_HERO, queueRunning: null, queueWaiting: 3 }, engineMetrics: true });
    expect(t.queue).toBeNull();
  });

  it("IR-344: a zero wait is not called out", () => {
    const t = tiles({ hero: { ...ENGINE_HERO, queueWaiting: 0, queueWaitMs: 0 }, engineMetrics: true });
    expect(t.queueSub).toBe("running");
  });
});

describe("hero note by source (IR-327)", () => {
  it("names the live source and window", () => {
    expect(heroMetricsNote({ stale: false, detected: true, engineMetrics: false, source: "live" })).toBe(
      "no engine metrics · live from captured requests · 60 s window",
    );
  });

  it("names the captured source and window", () => {
    expect(heroMetricsNote({ stale: false, detected: true, engineMetrics: false, source: "captured" })).toBe(
      "no engine metrics · decode and TTFT from captured requests · 60 s window",
    );
  });
});
