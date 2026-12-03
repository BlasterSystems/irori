import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { engineReportsMetrics, heroBackendLabel, heroMetricsNote, heroStateView, heroWithCaptured, type HeroData } from "../src/overview";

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

describe("engine metrics presence (IR-320)", () => {
  it("is false when the probe read no metric at all", () => {
    expect(engineReportsMetrics(NO_METRICS)).toBe(false);
  });

  it("is true when any single metric is present, an idle zero included", () => {
    for (const key of ["decodeTps", "prefillTps", "queueRunning", "queueWaiting", "kvCachePct", "ttftP95Ms", "ttftMeanMs", "e2eP95Ms", "itlP95Ms", "tpotMeanMs", "cacheHitPct"] as const) {
      expect(engineReportsMetrics({ ...NO_METRICS, [key]: 0 })).toBe(true);
    }
  });
});

describe("hero state chip (IR-320)", () => {
  it("shows OFFLINE for a stale probe, whatever the setup says", () => {
    expect(heroStateView({ stale: true, setupStatus: "running", detected: true })?.label).toBe("OFFLINE");
    expect(heroStateView({ stale: true, setupStatus: "starting", detected: false })?.label).toBe("OFFLINE");
  });

  it("shows starting while the setup is starting", () => {
    expect(heroStateView({ stale: false, setupStatus: "starting", detected: true })?.label).toBe("starting");
  });

  it("shows starting while a running setup's engine is not yet detected", () => {
    expect(heroStateView({ stale: false, setupStatus: "running", detected: false })?.label).toBe("starting");
  });

  it("shows no chip for a running setup with a detected engine, metrics or not", () => {
    expect(heroStateView({ stale: false, setupStatus: "running", detected: true })).toBeNull();
  });

  it("shows no chip for an unmanaged engine, which is detected by definition", () => {
    expect(heroStateView({ stale: false, setupStatus: null, detected: true })).toBeNull();
  });
});

describe("hero backend label (IR-320)", () => {
  it("names a metrics-less fallback detection openai-compatible, not vllm", () => {
    expect(heroBackendLabel("vllm", true, false)).toBe("openai-compatible");
  });

  it("keeps vllm when the engine reports metrics", () => {
    expect(heroBackendLabel("vllm", true, true)).toBe("vllm");
  });

  it("keeps other backends and omits an unknown one", () => {
    expect(heroBackendLabel("ds4", true, false)).toBe("ds4");
    expect(heroBackendLabel("atlas", true, true)).toBe("atlas"); // IR-338: named, not "openai-compatible"
    expect(heroBackendLabel("unknown", false, false)).toBe("");
  });

  it("keeps vllm while the engine is not yet detected", () => {
    expect(heroBackendLabel("vllm", false, false)).toBe("vllm");
  });

  it("decides from the probe's own reading, so captured values cannot flip it back (IR-321)", () => {
    const filled = heroWithCaptured(NO_METRICS, { model: NO_METRICS.model, requests: 29, timedRequests: 27, windowSec: 60, fetchedAtMs: 0, decodeTpsPerStream: 101.7, decodeTpsTotal: 110.2, ttftP50Ms: 300, ttftP95Ms: 450.4 });
    expect(engineReportsMetrics(filled)).toBe(true);
    expect(heroBackendLabel(filled.backend, true, engineReportsMetrics(NO_METRICS))).toBe("openai-compatible");
  });
});

describe("no-metrics note (IR-320)", () => {
  it("says so once for a detected engine without metrics", () => {
    expect(heroMetricsNote({ stale: false, detected: true, engineMetrics: false })).toBe("no engine metrics");
  });

  it("is absent with metrics, before detection, or on a stale probe", () => {
    expect(heroMetricsNote({ stale: false, detected: true, engineMetrics: true })).toBeNull();
    expect(heroMetricsNote({ stale: false, detected: false, engineMetrics: false })).toBeNull();
    expect(heroMetricsNote({ stale: true, detected: true, engineMetrics: false })).toBeNull();
  });
});

describe("Overview wiring (IR-320)", () => {
  it("no longer derives the chip from an empty decode speed", () => {
    expect(OVERVIEW_SRC).not.toContain('p.hero.decodeTps === null) return { cls: "", dot: "dot--run", label: "starting" }');
    expect(OVERVIEW_SRC).toContain("heroStateView({");
    expect(OVERVIEW_SRC).toContain("heroBackendLabel(");
    expect(OVERVIEW_SRC).toContain("heroMetricsNote(");
  });
});
