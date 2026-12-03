import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { tierFromWidth } from "../src/tiers";
import { tokenCostMinor } from "@irori/core";
import type { AnalyticsPoint, AnalyticsSeries, HardwareSnapshot, LlmPortSnapshot, SseEvent } from "@irori/core";
import type { LlmHistoryPoint } from "../src/api";
import {
  binFleetPower,
  computeNasData,
  computePower,
  coverageLabel,
  feedLineText,
  feedLines,
  fleetEnergyKwh,
  fleetPowerSeries,
  fleetTemps,
  hottestSourceLabel,
  fmtEnergy,
  heroDataForPort,
  heroSpark,
  heroTiles,
  OVERVIEW_RANGES,
  peakDecode,
  peakSubLabel,
  pickPrimaryPort,
  powerBarSlot,
  relativeTime,
  tokenTotals,
} from "../src/overview";

function port(overrides: Partial<LlmPortSnapshot> = {}): LlmPortSnapshot {
  return {
    port: 8000,
    host: "127.0.0.1",
    backend: "exl3",
    detected: true,
    model: "GLM-5.3-Flash-EXL3",
    decodeTps: null,
    prefillTps: null,
    queueRunning: null,
    queueWaiting: null,
    kvCachePct: null,
    ttftP95Ms: null,
    ttftMeanMs: null,
    e2eP95Ms: null,
    itlP95Ms: null,
    engineMeta: null,
    tokens: null,
    probedAtMs: 1,
    listener: null,
    origin: "unknown",
    originSetupId: null,
    ...overrides,
  };
}

describe("pickPrimaryPort", () => {
  it("prefers the busiest serving port", () => {
    const busy = port({ port: 8000, decodeTps: 10 });
    const busier = port({ port: 8001, decodeTps: 142 });
    expect(pickPrimaryPort([busy, busier])?.port).toBe(8001);
  });

  it("falls back to a detected idle port, then to the first port", () => {
    expect(pickPrimaryPort([port({ decodeTps: null })])?.port).toBe(8000);
    // no detected port at all → first port wins (stable order)
    expect(pickPrimaryPort([port({ detected: false, model: null }), port({ port: 8001, detected: false, model: null })])?.port).toBe(8000);
    expect(pickPrimaryPort([])).toBeNull();
    expect(pickPrimaryPort(null)).toBeNull();
  });
});

describe("heroDataForPort", () => {
  it("maps one port snapshot to the six hero stats", () => {
    const hero = heroDataForPort(port({ decodeTps: 65, queueRunning: 2, kvCachePct: 32 }));
    expect(hero).toMatchObject({ port: 8000, backend: "exl3", model: "GLM-5.3-Flash-EXL3", decodeTps: 65, queueRunning: 2, kvCachePct: 32 });
    expect(hero.cacheHitPct).toBeNull();
  });
});

const HIST: LlmHistoryPoint[] = [
  { t: 1, decodeTps: 100, prefillTps: 2000, queueRunning: 1, queueWaiting: 0, kvCachePct: 50, ttftP95Ms: 80, samples: 5 },
  { t: 2, decodeTps: 168, prefillTps: null, queueRunning: 0, queueWaiting: 2, kvCachePct: 60, ttftP95Ms: 82, samples: 5 },
  { t: 3, decodeTps: null, prefillTps: 3100, queueRunning: null, queueWaiting: null, kvCachePct: null, ttftP95Ms: null, samples: 0 },
];

describe("hero spark + peak", () => {
  it("peaks at the highest decode sample", () => {
    expect(peakDecode(HIST)).toBe(168);
    expect(peakDecode([{ t: 1, decodeTps: null, prefillTps: null, queueRunning: null, queueWaiting: null, kvCachePct: null, ttftP95Ms: null, samples: 0 }])).toBeNull();
  });

  it("IR-235: the peak sub-label names its bucket granularity", () => {
    expect(peakSubLabel("hour", 86.4)).toBe("peak 86 tok/s · 1h");
    expect(peakSubLabel("minute", 105.6)).toBe("peak 106 tok/s · 1m");
    expect(peakSubLabel("day", 45)).toBe("peak 45 tok/s · 1d");
  });

  it("IR-341: the live tier names the ring's actual coverage", () => {
    expect(peakSubLabel("30m", 38, "last 6m")).toBe("peak 38 tok/s · last 6m");
  });

  it("IR-341: a fully covered ring keeps the granularity peak label", () => {
    const tiles = heroTiles({
      hero: heroDataForPort(port({ decodeTps: 34, prefillTps: 124303 })),
      engineMetrics: true,
      live: null,
      captured: null,
      peak: { granularity: "30m", peak: 38, windowLabel: undefined },
      nowMs: 0,
    });
    expect(tiles.decodeSub).toBe("peak 38 tok/s · 30m");
  });

  it("charts decode and prefill as two series with independent zero-floored scales", () => {
    const chart = heroSpark(HIST, "30m");
    expect(chart.series.map((s) => s.label)).toEqual(["decode 30m", "prefill 30m"]);
    expect(chart.series[0]?.points).toEqual([100, 168, null]);
    expect(chart.series[1]?.points).toEqual([2000, null, 3100]);
    // IR-110: each series owns its scale (decode ≤168, prefill ≤3100); the
    // chart-level domain is the union and prefill is not flattened by decode.
    expect(chart.series[0]?.scale).toEqual({ min: 0, max: 168 });
    expect(chart.series[1]?.scale).toEqual({ min: 0, max: 3100 });
    expect(chart.yMin).toBe(0);
    expect(chart.yMax).toBe(3100);
    expect(chart.paths.length).toBe(2);
    expect(chart.paths[0]?.d).toBe("M0.00,52.62 L300.00,0.00");
    expect(chart.paths[1]?.d).toBe("M0.00,46.13 l0.01,0 M600.00,0.00 l0.01,0");
  });

  it("labels follow the selected range", () => {
    expect(heroSpark(HIST, "24h").series.map((s) => s.label)).toEqual(["decode 24h", "prefill 24h"]);
  });

  it("IR-340: both series stay legible when prefill dwarfs decode", () => {
    const FAST: LlmHistoryPoint[] = [
      { t: 1, decodeTps: 0, prefillTps: null, queueRunning: null, queueWaiting: null, kvCachePct: null, ttftP95Ms: null, samples: 1 },
      { t: 2, decodeTps: 40, prefillTps: 65600, queueRunning: null, queueWaiting: null, kvCachePct: null, ttftP95Ms: null, samples: 1 },
      { t: 3, decodeTps: 12, prefillTps: 30000, queueRunning: null, queueWaiting: null, kvCachePct: null, ttftP95Ms: null, samples: 1 },
    ];
    const chart = heroSpark(FAST, "last 30m");
    // Per-series 0-floored domains (IR-110): decode spans the full plot height
    // instead of the 40/65600 ≈ 0.06 % it filled on IR-331's shared scale.
    expect(chart.series[0]?.scale).toEqual({ min: 0, max: 40 });
    expect(chart.series[1]?.scale).toEqual({ min: 0, max: 65600 });
    expect(chart.yMin).toBe(0);
    expect(chart.yMax).toBe(65600);
    expect(chart.paths.length).toBe(2);
    expect(chart.paths[0]?.d).toBe("M0.00,130.00 L300.00,0.00 L600.00,91.00");
    expect(chart.paths[1]?.d).toBe("M300.00,0.00 L600.00,70.55");
  });
});

describe("coverageLabel", () => {
  /** Two samples spanning exactly `coveredMs`. */
  const pts = (coveredMs: number): Array<{ t: number }> => [{ t: 0 }, { t: coveredMs }];

  it("IR-341: names the ring's actual coverage when it is younger than the window", () => {
    expect(coverageLabel(pts(330_000), 1_800_000)).toBe("last 6m"); // 5.5 m → ceil 6
    expect(coverageLabel(pts(1_740_000), 1_800_000)).toBe("last 29m");
    expect(coverageLabel([{ t: 5 }], 1_800_000)).toBe("last 1m"); // single sample
  });

  it("keeps the tier label when the window is fully covered", () => {
    expect(coverageLabel(pts(1_800_000), 1_800_000)).toBe("last 30m");
    expect(coverageLabel(pts(1_798_000), 1_800_000)).toBe("last 30m"); // within one 2 s sample
  });
});

const SERIES: AnalyticsSeries[] = [
  {
    key: "a",
    label: "spark1",
    points: [
      { t: 1, watts: 80, coverage: 0.9 } as never,
      { t: 2, watts: 87, coverage: 0.98 } as never,
    ],
  },
  {
    key: "b",
    label: "spark2",
    points: [
      { t: 1, watts: null, coverage: null } as never,
      { t: 2, watts: 74, coverage: 0.95 } as never,
    ],
  },
];

describe("computePower", () => {
  it("takes the latest readable watts per node and sums the fleet", () => {
    const power = computePower(SERIES);
    expect(power.nodes).toEqual([
      { key: "a", label: "spark1", watts: 87, coverage: 0.98 },
      { key: "b", label: "spark2", watts: 74, coverage: 0.95 },
    ]);
    expect(power.fleetNow).toBe(161);
    expect(power.coverage).toBeCloseTo((0.98 + 0.95) / 2);
  });

  it("stays null when nothing is readable", () => {
    const power = computePower([{ key: "a", label: "spark1", points: [{ t: 1, watts: null, coverage: null } as never] }]);
    expect(power.fleetNow).toBeNull();
    expect(power.coverage).toBeNull();
    expect(power.nodes[0]?.watts).toBeNull();
  });
});

describe("computeNasData + relativeTime", () => {
  it("picks the largest mount for the store bar", () => {
    const nas = computeNasData(14, "2026-10-20T09:00:00.000Z", {
      storage: [
        { mount: "/", fs: "ext4", totalBytes: 100, usedBytes: 10 },
        { mount: "/mnt/nas", fs: "ext4", totalBytes: 8000, usedBytes: 2400 },
      ],
    } as never);
    expect(nas).toMatchObject({ modelCount: 14, storeUsedBytes: 2400, storeTotalBytes: 8000, storePct: 30 });
  });

  it("renders unknown model counts as null, not zero", () => {
    expect(computeNasData(null, null, null).modelCount).toBeNull();
  });

  it("formats relative time", () => {
    const now = Date.parse("2026-10-20T10:00:00.000Z");
    expect(relativeTime("2026-10-20T09:59:30.000Z", now)).toBe("30s ago");
    expect(relativeTime("2026-10-20T09:55:00.000Z", now)).toBe("5m ago");
    expect(relativeTime("2026-10-20T06:00:00.000Z", now)).toBe("4h ago");
    expect(relativeTime("2026-10-17T10:00:00.000Z", now)).toBe("3d ago");
    expect(relativeTime("not-a-date", now)).toBeNull();
    expect(relativeTime(null, now)).toBeNull();
  });
});

describe("feedLines", () => {
  const names = new Map([["a", "spark1"]]);
  const nodeName = (id: string): string => names.get(id) ?? "node";
  const nodeOnline = { type: "node-online", serverTimeMs: 1, nodeId: "a", agentVersion: "0.3.0" } as const;

  it("maps every event class into one feed", () => {
    const events: SseEvent[] = [
      nodeOnline,
      { type: "job", serverTimeMs: 2, nodeId: "a", jobId: "j", kind: "push", status: "succeeded", exitCode: 0, durationMs: 372_000, params: {} },
      { type: "thermal", serverTimeMs: 3, nodeId: "a", gpuIndex: 0, active: [] },
      { type: "thermal", serverTimeMs: 4, nodeId: "a", gpuIndex: 0, active: ["HW Slowdown"] },
      { type: "bench", serverTimeMs: 5, nodeId: "a", runId: "r", bench: "decode", status: "completed", progress: null },
      { type: "setup-state", serverTimeMs: 6, setupId: "s", status: "running", health: "healthy", lastError: null },
      { type: "setup-transfer", serverTimeMs: 7, setupId: "s", transferId: "t", stageIndex: 0, stageCount: 2, label: "GLM → spark2", nodeId: "a", jobId: null, status: "running", progress: { bytes: null, percent: 44, rateBytesPerSec: null, etaSeconds: null } },
      { type: "node-offline", serverTimeMs: 8, nodeId: "zzz", agentVersion: null },
    ];
    const lines = feedLines(events, nodeName);
    expect(lines.map((l) => l.text)).toEqual([
      "spark1 · online",
      "spark1 · push succeeded · 6m 12s",
      "spark1 · GPU0 throttle cleared",
      "spark1 · GPU0 throttle: HW Slowdown",
      "spark1 · decode bench completed",
      "setup · running · healthy",
      "transfer · GLM → spark2 running · 44%",
      "node · offline",
    ]);
  });

  it("renders throttled setup-log engine lines with node and setup name (IR-124)", () => {
    const lines = feedLines(
      [
        { type: "setup-log", serverTimeMs: 9, setupId: "s", nodeId: "a", name: "glm-main", line: "loading weights shard 3/4" },
        { type: "setup-log", serverTimeMs: 10, setupId: "s", nodeId: "zzz", name: "qwen", line: "AVG decode 37.9 tok/s" },
      ] as SseEvent[],
      nodeName,
    );
    expect(lines.map((l) => l.text)).toEqual([
      "spark1 · glm-main: loading weights shard 3/4",
      "node · qwen: AVG decode 37.9 tok/s",
    ]);
  });

  it("caps at the requested length, newest last", () => {
    const events: SseEvent[] = Array.from({ length: 40 }, (_, i) => ({ ...nodeOnline, serverTimeMs: i }) as SseEvent);
    const lines = feedLines(events, nodeName, 30);
    expect(lines).toHaveLength(30);
    expect(lines[0]?.t).toBe(10);
    expect(lines.at(-1)?.t).toBe(39);
  });

  it("never renders snapshot/llm/heartbeat frames", () => {
    const lines = feedLines(
      [
        { type: "snapshot", serverTimeMs: 1, nodeId: "a", snapshot: {} as never },
        { type: "heartbeat", serverTimeMs: 2 },
      ],
      nodeName,
    );
    expect(lines).toEqual([]);
  });

  it("renders job-progress output with node and kind from the job context (IR-102)", () => {
    const events: SseEvent[] = [
      { type: "job-progress", serverTimeMs: 2, nodeId: "a", jobId: "j", seq: 1, line: " 163.6G 79%  111 MB/s  0:05:19" },
    ];
    const lines = feedLines(events, nodeName, 30, (id) =>
      id === "j" ? { nodeId: "a", kind: "sync-local" } : undefined,
    );
    expect(lines.map((l) => l.text)).toEqual(["spark1 · sync-local:  163.6G 79%  111 MB/s  0:05:19"]);
  });

  it("falls back to the frame's node when no job context exists (IR-102)", () => {
    const events: SseEvent[] = [
      { type: "job-progress", serverTimeMs: 2, nodeId: "a", jobId: "unknown", seq: 1, line: "progress line" },
    ];
    const lines = feedLines(events, nodeName);
    expect(lines.map((l) => l.text)).toEqual(["spark1 · progress line"]);
  });

  it("labels job lines with the model from job params (IR-121)", () => {
    const events: SseEvent[] = [
      { type: "job", serverTimeMs: 2, nodeId: "a", jobId: "j", kind: "sync-local", status: "running", exitCode: null, durationMs: null, params: { name: "Ornith-1.5-122B-EXL3-EAQv1-4-bpw" } },
      { type: "job-progress", serverTimeMs: 3, nodeId: "a", jobId: "j", seq: 1, line: " 38.09G 58% 113.35MB/s 0:03:57" },
    ];
    const lines = feedLines(events, nodeName, 30, (id) =>
      id === "j" ? { nodeId: "a", kind: "sync-local", params: { name: "Ornith-1.5-122B-EXL3-EAQv1-4-bpw" } } : undefined,
    );
    expect(lines.map((l) => l.text)).toEqual([
      "spark1 · sync-local Ornith-1.5-122B-EXL3-EAQv1-4-bpw started",
      "spark1 · sync-local Ornith-1.5-122B-EXL3-EAQv1-4-bpw:  38.09G 58% 113.35MB/s 0:03:57",
    ]);
  });

  it("labels download batches by entry count, unnamed entries included (IR-121)", () => {
    const events: SseEvent[] = [
      { type: "job", serverTimeMs: 2, nodeId: "a", jobId: "j", kind: "download-queue", status: "running", exitCode: null, durationMs: null, params: { downloads: [{ source: "org/one" }, { source: "org/two", name: "two" }] } },
    ];
    const lines = feedLines(events, nodeName);
    expect(lines.map((l) => l.text)).toEqual(["spark1 · download-queue 2 models started"]);
  });

  it("summarizes payload-JSON lines in the feed and keeps short progress lines (IR-248)", () => {
    const report = JSON.stringify({ report: { local: [], store: { models: [] } }, generatedAtMs: 1 }).padEnd(11_624, "x");
    expect(feedLineText("models-inventory", report)).toBe("models-inventory: report written · 11.4 KB");
    expect(feedLineText("hygiene-clean", '{"outcomes":[]}')).toBe("hygiene-clean: report written");
    expect(feedLineText("sync-local", "  163.6G 79%  111 MB/s  0:05:19")).toBe("  163.6G 79%  111 MB/s  0:05:19");
    expect(feedLineText(undefined, report)).toBe("job: report written · 11.4 KB");
  });

  it("appends the queue row's reason to a failed download-queue batch (IR-244)", () => {
    const events: SseEvent[] = [
      {
        type: "job",
        serverTimeMs: 1,
        nodeId: "a",
        kind: "download-queue",
        status: "failed",
        durationMs: 1000,
        params: { downloads: [{ source: "brandonmusic/Inkling-2-Small-NVFP4-CSF-Flare", name: "Inkling-2-Small-NVFP4-CSF-Flare" }] },
      } as unknown as SseEvent,
    ];
    const reason = "ManifestError: cannot infer a runtime: repository has no safetensors, bin, or GGUF weights";
    const lines = feedLines(events, nodeName, 30, undefined, (n) => (n === "Inkling-2-Small-NVFP4-CSF-Flare" ? reason : null));
    expect(lines[0]!.text).toBe(`spark1 · download-queue Inkling-2-Small-NVFP4-CSF-Flare failed · 1s · ${reason}`);
    // No matching row / other kinds: text unchanged.
    const plain = feedLines(events, nodeName, 30);
    expect(plain[0]!.text).toBe("spark1 · download-queue Inkling-2-Small-NVFP4-CSF-Flare failed · 1s");
  });
});

// ─── source pins (DOM-free, per chrome-markup convention) ───────────────────

const OVERVIEW_SRC = readFileSync(new URL("../src/components/OverviewView.vue", import.meta.url), "utf8");

describe("OverviewView source pins", () => {
  it("keeps the page contract: per-process heroes, nodes grid, one feed, menu-owned add-node", () => {
    expect(OVERVIEW_SRC).toContain("heroProcesses");
    expect(OVERVIEW_SRC).toContain("statgrid statgrid--6");
    expect(OVERVIEW_SRC).toContain(">Telemetry</h3>");
    // IR-224 S4: Add node lives in the shell menu — the pagehead has no CTA.
    expect(OVERVIEW_SRC).not.toContain("Add node…</button>");
    expect(OVERVIEW_SRC).toContain('class="hero-grid section-gap"');
    expect(OVERVIEW_SRC).toContain("fetchLlmHistory(nodeId, range.value)");
  });

  it("leads with nodes above power/nas and auto-scrolls the feed (IR-108/IR-109)", () => {
    // IR-108: the nodes section swapped places with the fleet power/NAS row.
    expect(OVERVIEW_SRC.indexOf(">Nodes</h2>")).toBeGreaterThan(-1);
    expect(OVERVIEW_SRC.indexOf(">Nodes</h2>")).toBeLessThan(OVERVIEW_SRC.indexOf(">Power</h3>")); // nodes above power — anchor updated for the IR-285 shell
    // IR-109: the newest-last feed scrolls to the latest line.
    expect(OVERVIEW_SRC).toContain('ref="feedLog"');
    expect(OVERVIEW_SRC).toContain("feedLog.value.scrollTop = feedLog.value.scrollHeight");
  });

  it("spans a single serving process across the full row (no dead column)", () => {
    expect(OVERVIEW_SRC).toContain("'hero-grid--single': heroProcesses.length === 1");
    expect(OVERVIEW_SRC).toContain(".hero-grid--single");
  });

  it("has no fleet lens filter and no head-anchored hero", () => {
    expect(OVERVIEW_SRC).not.toContain('const lens = ref<Lens>');
    expect(OVERVIEW_SRC).not.toContain('aria-label="Lens"');
    expect(OVERVIEW_SRC).not.toContain("60m window");
  });

  it("scales decode and prefill independently on every tier — no ring-tier override (IR-340)", () => {
    expect(OVERVIEW_SRC).not.toContain("heroLiveSpark");
    expect(OVERVIEW_SRC).not.toContain("perSeriesScale");
  });

  it("IR-341: the live tier names the ring's actual coverage, not the tier", () => {
    expect(OVERVIEW_SRC).toContain("coverageLabel(points, 1_800_000)");
    expect(OVERVIEW_SRC).toContain("heroSpark(points, coverage)");
    expect(OVERVIEW_SRC).toContain('coverage === "last 30m" ? undefined : coverage');
    expect(OVERVIEW_SRC).not.toContain('heroSpark(points, "last 30m")');
  });

  it("hero head is title + one mono meta line, chips only when degraded (IR-127)", () => {
    expect(OVERVIEW_SRC).toContain('class="hero__title"');
    expect(OVERVIEW_SRC).toContain('class="hero__meta"');
    expect(OVERVIEW_SRC).toContain("heroStateView");
    expect(OVERVIEW_SRC).toContain("card--stale");
    // healthy is the absence of chrome (IR-103 rule): no kind/backend/SERVING
    expect(OVERVIEW_SRC).not.toContain('">{{ p.kind }}');
    expect(OVERVIEW_SRC).not.toContain("{{ servingState(");
    // the ttft/itl placeholder is deleted — null latency stats simply don't render
    expect(OVERVIEW_SRC).not.toContain("appear with the first requests");
  });

  it("width tiers: menu-owned persisted range, power pinned 24h, sparkline hidden only on small (IR-128, IR-224)", () => {
    // IR-224 S4/S6: the range lives in the shell menu store (default 24h) —
    // the pagehead has no range surfaces any more.
    expect(OVERVIEW_SRC).not.toContain(`v-if="tier === 'full'" class="seg"`);
    expect(OVERVIEW_SRC).not.toContain('class="select range-select"');
    expect(OVERVIEW_SRC).toContain("const range = overviewRange;");
    // IR-224 S6 owner revision: the power card is pinned to the 24 h window —
    // by default and when 30 m is selected it never follows the menu range.
    expect(OVERVIEW_SRC).toContain('const POWER_WINDOW: OverviewRange = "24h";');
    expect(OVERVIEW_SRC).toContain('fetchAnalytics("power", POWER_WINDOW, "node")');
    expect(OVERVIEW_SRC).toContain("Energy · 24 h");
    expect(OVERVIEW_SRC).not.toContain("Energy · {{ rangeLabel }}");
    // Fleet now + per-node barrows read live snapshots, never range buckets.
    expect(OVERVIEW_SRC).toContain("snapshotNodeWatts");
    expect(OVERVIEW_SRC).toContain("liveFleetNow");
    expect(OVERVIEW_SRC).toContain("tier !== 'small' && chartSource(p) !== null");
    expect(OVERVIEW_SRC).toContain('html[data-tier="small"] .hero-grid');
    expect(OVERVIEW_SRC).not.toContain("@media (max-width: 900px)"); // superseded by the tier store
  });

  it("hero tiles hide on null data and pin the working state (IR-344/346)", () => {
    expect(OVERVIEW_SRC).toContain('v-if="tilesFor(p).queue !== null"');
    expect(OVERVIEW_SRC).toContain("tilesFor(p).prefill === null && tilesFor(p).prefillBusy");
    expect(OVERVIEW_SRC).toContain('tilesFor(p).prefillBusy ? "working"');
    expect(OVERVIEW_SRC).toContain('count === 3) return "statgrid statgrid--3"');
  });

  it("has no fleet-temps card on any tier; the page head keeps the hottest summary (IR-348)", () => {
    expect(OVERVIEW_SRC).not.toContain('class="card tempscard');
    expect(OVERVIEW_SRC).not.toContain("tempsbody");
    expect(OVERVIEW_SRC).not.toContain("tempitem");
    expect(OVERVIEW_SRC).not.toContain("— OFFLINE");
    expect(OVERVIEW_SRC).toContain("hottest <span"); // page-head token on every tier
    expect(OVERVIEW_SRC).toContain("fleetTemps(");
  });

  it("renders the Main+Rail shell: power in main, token/NAS/caps/feed in the rail (IRI-159)", () => {
    expect(OVERVIEW_SRC).toContain('<div class="ov-shell"');
    expect(OVERVIEW_SRC).toContain("ov-shell--flat"); // >1 serving hero flattens the shell
    expect(OVERVIEW_SRC).toContain('class="nodes-grid"');
    expect(OVERVIEW_SRC).toContain(".nodes-grid > :last-child:nth-child(odd)"); // 1–3 nodes waste nothing
    expect(OVERVIEW_SRC).not.toContain("thermal-alert"); // IR-287: alert row removed
    expect(OVERVIEW_SRC).toContain("hero-split"); // hero body splits stats | chart
    // rail composition order: token stats → NAS store → clock caps → feed
    const railIdx = OVERVIEW_SRC.indexOf('<aside class="rail">');
    const tokenIdx = OVERVIEW_SRC.indexOf(">Token stats</h3>");
    const nasIdx = OVERVIEW_SRC.indexOf(">NAS store</span>");
    const capsIdx = OVERVIEW_SRC.indexOf('aria-label="Fleet clock caps"');
    const feedIdx = OVERVIEW_SRC.indexOf(">Telemetry</h3>");
    const updatesIdx = OVERVIEW_SRC.indexOf(">Updates</h3>");
    expect(railIdx).toBeGreaterThan(-1);
    expect(tokenIdx).toBeGreaterThan(railIdx);
    expect(nasIdx).toBeGreaterThan(tokenIdx);
    expect(capsIdx).toBeGreaterThan(nasIdx);
    expect(feedIdx).toBeGreaterThan(capsIdx);
    expect(updatesIdx).toBeGreaterThan(feedIdx); // updates stays full-width below the shell
    // IR-285: hero → Nodes → Power inside the main column; Network card below the shell
    const shellIdx = OVERVIEW_SRC.indexOf('<div class="ov-shell"');
    const mainIdx = OVERVIEW_SRC.indexOf('<div class="maincol">');
    const heroIdx = OVERVIEW_SRC.indexOf('class="hero-grid section-gap"');
    const nodesH2Idx = OVERVIEW_SRC.indexOf('<h2 class="h2-gap">Nodes</h2>');
    const nodesGridIdx = OVERVIEW_SRC.indexOf('class="nodes-grid"');
    const powerIdx = OVERVIEW_SRC.indexOf(">Power</h3>");
    const netIdx = OVERVIEW_SRC.indexOf("<NetworkCard");
    expect(mainIdx).toBeGreaterThan(shellIdx);
    expect(heroIdx).toBeGreaterThan(mainIdx);
    expect(nodesH2Idx).toBeGreaterThan(heroIdx);
    expect(nodesGridIdx).toBeGreaterThan(nodesH2Idx);
    expect(powerIdx).toBeGreaterThan(nodesGridIdx);
    const railEndIdx = OVERVIEW_SRC.indexOf("</aside>");
    expect(netIdx).toBeGreaterThan(railEndIdx); // network card below the shell (gate call)
    expect(updatesIdx).toBeGreaterThan(netIdx); // and before Updates
  });
});

describe("width tier store (IR-128)", () => {
  it("bounds the tiers at 900 and 1440 to match the shipped hero-grid collapse", () => {
    expect(tierFromWidth(320)).toBe("small");
    expect(tierFromWidth(900)).toBe("small");
    expect(tierFromWidth(901)).toBe("medium");
    expect(tierFromWidth(1440)).toBe("medium");
    expect(tierFromWidth(1441)).toBe("full");
  });
});

describe("fleet temperatures (IR-129)", () => {
  function snap(gpuTemps: Array<number | null>, cpuTemp: number | null): HardwareSnapshot {
    return {
      schemaVersion: 1,
      agentVersion: "0.3.0",
      hostname: "h",
      transport: "ws",
      timestampMs: 1,
      cpu: { model: "GB10", cores: 10, usagePct: 10, tempC: cpuTemp, packagePowerW: null },
      memory: { totalBytes: 1, usedBytes: 0, swapTotalBytes: null, swapUsedBytes: null },
      unifiedMemory: null,
      storage: [],
      network: [],
      memoryBandwidth: null,
      kernel: null,
      gpus: gpuTemps.map((tempC, index) => ({ index, name: `GPU ${index}`, uuid: null, usagePct: null, tempC, memUsedBytes: null, memTotalBytes: null, powerW: null, powerLimitW: null, smClockMHz: null, smClockMaxMHz: null, throttleReasons: [], processes: [] })),
    };
  }
  const node = (id: string, name: string, online: boolean, snapshot: HardwareSnapshot | null) => ({ id, name, online, snapshot });

  it("orders hottest first across gpu and cpu readings", () => {
    const r = fleetTemps([
      node("a", "DGX-1", true, snap([71], 62)),
      node("b", "DGX-2", true, snap([63], 61)),
      node("c", "DGX-3", true, snap([58, 88], 57)), // hottest GPU wins the item max
    ]);
    expect(r.items.map((i) => i.name)).toEqual(["DGX-3", "DGX-1", "DGX-2"]);
    expect(r.hottest).toEqual({ name: "DGX-3", tempC: 88, source: "gpu" });
  });

  it("names the CPU when the hottest reading is a CPU package (IR-287)", () => {
    const r = fleetTemps([
      node("a", "DGX-1", true, snap([66], 75.8)),
      node("b", "DGX-3", true, snap([70], 52)),
    ]);
    expect(r.hottest).toEqual({ name: "DGX-1", tempC: 75.8, source: "cpu" });
  });

  it("names both sensors on a GPU = CPU tie, and the sole axis when one is missing (IR-287)", () => {
    expect(fleetTemps([node("a", "DGX-1", true, snap([71], 71))]).hottest).toEqual({ name: "DGX-1", tempC: 71, source: "both" });
    expect(fleetTemps([node("a", "DGX-1", true, snap([], 64))]).hottest).toEqual({ name: "DGX-1", tempC: 64, source: "cpu" });
    expect(fleetTemps([node("a", "DGX-1", true, snap([64], null))]).hottest).toEqual({ name: "DGX-1", tempC: 64, source: "gpu" });
  });

  it("labels the sensor for the page head (IR-287)", () => {
    expect(hottestSourceLabel("gpu")).toBe("GPU");
    expect(hottestSourceLabel("cpu")).toBe("CPU");
    expect(hottestSourceLabel("both")).toBe("GPU/CPU");
  });

  it("sinks offline nodes and marks sensor-less axes with null", () => {
    const r = fleetTemps([
      node("a", "DGX-1", false, snap([50], 50)), // offline: data is history
      node("b", "DGX-2", true, snap([], null)), // online, no readable sensors
    ]);
    expect(r.items[0]).toMatchObject({ name: "DGX-2", gpu: null, cpu: null, max: -1, online: true });
    expect(r.items[1]).toMatchObject({ name: "DGX-1", online: false, max: -2 });
    expect(r.hottest).toBeNull();
  });
});

describe("overview range filter + fleet aggregation (IRI-025)", () => {
  function point(t: number, patch: Partial<AnalyticsPoint> = {}): AnalyticsPoint {
    return {
      t,
      coverage: null,
      usedBytes: null,
      totalBytes: null,
      gpuUsedBytes: null,
      decodeTps: null,
      prefillTps: null,
      watts: null,
      gpuW: null,
      cpuW: null,
      baseW: null,
      gpuMin: null,
      gpuMax: null,
      gpuAvg: null,
      cpuMin: null,
      cpuMax: null,
      cpuAvg: null,
      throttled: null,
      generated: null,
      prompt: null,
      cached: null,
      ...patch,
    };
  }
  const sparkA: AnalyticsSeries = { key: "a", label: "DGX-1", points: [point(0, { watts: 60 }), point(60_000, { watts: 80 })] };
  const sparkB: AnalyticsSeries = { key: "b", label: "DGX-2", points: [point(0, { watts: 50 }), point(60_000, { watts: null })] };
  const nas: AnalyticsSeries = { key: "nas", label: "NAS", points: [point(0)] };
  const sparkIds = new Set(["a", "b"]);

  it("lists the six filter options with week/month labels over 7d/30d", () => {
    expect(OVERVIEW_RANGES.map((r) => r.value)).toEqual(["30m", "1h", "4h", "24h", "7d", "30d"]);
    expect(OVERVIEW_RANGES.find((r) => r.value === "7d")?.label).toBe("week");
    expect(OVERVIEW_RANGES.find((r) => r.value === "30d")?.label).toBe("month");
  });

  it("sums spark watts per bucket and skips the NAS", () => {
    const pts = fleetPowerSeries([sparkA, sparkB, nas], sparkIds);
    expect(pts).toEqual([
      { t: 0, w: 110 },
      { t: 60_000, w: 80 },
    ]);
  });

  it("integrates energy over bucket duration and returns null with no data", () => {
    const pts = fleetPowerSeries([sparkA], sparkIds);
    // (60 W + 80 W) held for a 60 s bucket = 2.33 Wh = 140/60000 kWh
    expect(fleetEnergyKwh(pts, 60_000)).toBeCloseTo(140 / 60_000, 9);
    expect(fleetEnergyKwh([{ t: 0, w: null }], 60_000)).toBeNull();
  });

  it("bins the fleet series to at most the target bar count", () => {
    const many: AnalyticsSeries = { key: "a", label: "x", points: Array.from({ length: 100 }, (_, i) => point(i * 60_000, { watts: 100 + i })) };
    const { bars, avgW } = binFleetPower(fleetPowerSeries([many], sparkIds), 60_000, 24);
    expect(bars.length).toBeLessThanOrEqual(24);
    expect(bars.length).toBeGreaterThan(0);
    expect(avgW).toBeCloseTo(149.5, 1);
  });

  it("emits per-bar energy and covered span from the bucket duration (IR-97)", () => {
    const pts = fleetPowerSeries([sparkA], sparkIds); // 60 W @ t0, 80 W @ t1, 60 s buckets
    const { bars } = binFleetPower(pts, 60_000);
    expect(bars[0]!.t).toBe(0);
    expect(bars[0]!.endT).toBe(60_000);
    expect(bars[0]!.w).toBe(60);
    expect(bars[0]!.wh).toBeCloseTo(1, 9); // 60 W held 60 s
    expect(bars[1]!.t).toBe(60_000);
    expect(bars[1]!.endT).toBe(120_000);
    expect(bars[1]!.w).toBe(80);
    expect(bars[1]!.wh).toBeCloseTo(80 / 60, 9); // 80 W held 60 s
    expect(binFleetPower([{ t: 0, w: null }], 60_000).bars).toEqual([]);
  });

  it("formats energy as Wh below a kWh and kWh above", () => {
    expect(fmtEnergy(0.83)).toBe("0.8 Wh");
    expect(fmtEnergy(3.1)).toBe("3.1 Wh");
    expect(fmtEnergy(148.8)).toBe("149 Wh");
    expect(fmtEnergy(1488)).toBe("1.49 kWh");
  });

  it("labels the covered slot per granularity", () => {
    const hhmm = (t: number) => {
      const d = new Date(t);
      return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    };
    const bar = (t: number, endT: number) => ({ t, endT, w: 60, wh: 1, pct: 10 });
    const minuteBase = new Date(2026, 10, 3, 14, 32).getTime();
    expect(powerBarSlot(bar(minuteBase, minuteBase + 60_000), "minute")).toBe(`${hhmm(minuteBase)} – ${hhmm(minuteBase + 60_000)}`);
    const hourBase = new Date(2026, 10, 3, 14, 0).getTime();
    expect(powerBarSlot(bar(hourBase, hourBase + 5 * 3_600_000), "hour")).toBe(`Nov 3 14:00 – ${hhmm(hourBase + 5 * 3_600_000)}`);
    const dayBase = new Date(2026, 10, 3).getTime();
    expect(powerBarSlot(bar(dayBase, dayBase + 86_400_000), "day")).toBe("Nov 3");
    expect(powerBarSlot(bar(dayBase, dayBase + 3 * 86_400_000), "day")).toBe("Nov 3 – Nov 5");
  });

  it("totals tokens over spark nodes only", () => {
    const tokens: AnalyticsSeries = { key: "a", label: "DGX-1", points: [point(0, { prompt: 1_000_000, cached: 200_000, generated: 100_000 })] };
    const totals = tokenTotals([tokens, nas], sparkIds);
    expect(totals).toEqual({ input: 1_000_000, cached: 200_000, generated: 100_000 });
    // IRI-072: pricing math moved server-side (core tokenCostMinor) — the web
    // formats only. Same semantics asserted there.
    expect(tokenCostMinor({ promptTokens: totals.input, cachedTokens: totals.cached, completionTokens: totals.generated }, { input: 0.15, cached: 0.015, output: 0.6, currency: "EUR" })).toBe(18);
  });
});
