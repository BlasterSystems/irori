// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { flushPromises, mount, shallowMount } from "@vue/test-utils";
import { nodeInfoSchema, type HealthFinding, type HubStatus } from "@irori/core";
import HubStatusBanner from "../src/components/HubStatusBanner.vue";
import OverviewView from "../src/components/OverviewView.vue";
import ServeView from "../src/components/ServeView.vue";
import SettingsView from "../src/components/SettingsView.vue";
import { fetchHubStatus } from "../src/api";
import { liveMock } from "./live-mock";

vi.mock("../src/live", async () => ({ live: (await import("./live-mock")).liveMock }));
vi.mock("../src/scrim", () => ({ vScrimClose: {} }));

const READY_STATUS: HubStatus = {
  ready: true,
  phase: "ready",
  reason: null,
  attempt: 1,
  retryInMs: null,
  version: "test",
  tag: null,
};
const DEGRADED_STATUS: HubStatus = {
  ready: false,
  phase: "retrying",
  reason: "database-unreachable",
  attempt: 2,
  retryInMs: 4_000,
  version: "test",
  tag: null,
};
const NO_DB_STATUS: HubStatus = {
  ready: false,
  phase: "no-database",
  reason: "no-database",
  attempt: 0,
  retryInMs: null,
  version: "test",
  tag: null,
};

const dbUnavailableFinding: HealthFinding = {
  nodeId: "",
  ruleId: "11111111-1111-4111-8111-111111111111",
  metric: "db_unavailable",
  severity: "critical",
  summary: "Database unavailable: 1 eq 1",
  since: "2026-12-22T22:49:59.000Z",
};

function resetLiveMock(): void {
  liveMock.hubStatus.value = null;
  liveMock.connected.value = false;
  liveMock.findings.value = [];
  liveMock.nodes.clear();
  liveMock.snapshots.clear();
  liveMock.jobs.clear();
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** Tolerant API stub for view mounts: every known endpoint returns a valid-ish shape. */
function overviewFetchStub(): Mock {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/v1/updates")) return jsonResponse({ baseline: null, nodes: [] });
    if (url.includes("/api/v1/analytics")) return jsonResponse({ range: "24h", granularity: "hour", series: [] });
    if (url.includes("/api/v1/models")) return jsonResponse({ page: 1, pageSize: 25, total: 0, models: [] });
    if (url.includes("/api/v1/setups") && !url.includes("/validate")) return jsonResponse({ setups: [] });
    if (url.includes("/api/v1/nodes")) return jsonResponse([]);
    if (["/api/v1/jobs", "/api/v1/quants", "/api/v1/health/findings", "/api/v1/bench"].some((e) => url.includes(e))) {
      return jsonResponse([]);
    }
    return jsonResponse({});
  });
}

beforeEach(() => {
  resetLiveMock();
  window.location.hash = "";
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  resetLiveMock();
  window.location.hash = "";
});

describe("fetchHubStatus (IR-372)", () => {
  it("parses 200 ready and 503 degraded payloads and treats 404 as legacy", async () => {
    const fetchStub = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(READY_STATUS, 200))
      .mockResolvedValueOnce(jsonResponse(DEGRADED_STATUS, 503))
      .mockResolvedValueOnce(jsonResponse({ error: "not found" }, 404));
    vi.stubGlobal("fetch", fetchStub);

    await expect(fetchHubStatus()).resolves.toEqual(READY_STATUS);
    await expect(fetchHubStatus()).resolves.toEqual(DEGRADED_STATUS);
    await expect(fetchHubStatus()).resolves.toBeNull();
    expect(fetchStub).toHaveBeenCalledWith(
      "/readyz",
      expect.objectContaining({ headers: { accept: "application/json" } }),
    );
  });

  it("treats an older hub's SPA HTML fallback on /readyz as legacy", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("<!doctype html><html></html>", { status: 200, headers: { "content-type": "text/html" } })),
    );
    await expect(fetchHubStatus()).resolves.toBeNull();
  });

  it("rejects an unexpected shape or status", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ nope: true }, 200)));
    await expect(fetchHubStatus()).rejects.toThrow("unexpected shape");
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ error: "boom" }, 500)));
    await expect(fetchHubStatus()).rejects.toThrow("HTTP 500");
  });
});

describe("HubStatusBanner (IR-373)", () => {
  it("renders nothing while null or ready", () => {
    for (const status of [null, READY_STATUS]) {
      const w = mount(HubStatusBanner, { props: { status } });
      expect(w.find(".health-banner").exists()).toBe(false);
      w.unmount();
    }
  });

  it("renders the degraded alert row with phase reason, retry and runbook hint", () => {
    const w = mount(HubStatusBanner, { props: { status: DEGRADED_STATUS } });
    const row = w.get(".health-banner__row");
    expect(row.attributes("role")).toBe("alert");
    expect(row.classes()).toContain("banner--critical");
    expect(row.text()).toContain("Database unavailable");
    expect(row.text()).toContain("Database unreachable — retrying in 4 s (attempt 2).");
    expect(row.text()).toContain("degraded routes keep answering");
    w.unmount();
  });

  it("names the no-database mode distinctly", () => {
    const w = mount(HubStatusBanner, { props: { status: NO_DB_STATUS } });
    expect(w.text()).toContain("No database configured");
    expect(w.text()).toContain("without DATABASE_URL");
    w.unmount();
  });
});

describe("App shell degraded state (IR-373)", () => {
  it("shows one global banner/status, makes no store-backed requests, and reloads on ready", async () => {
    const fetchStub = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/v1/version") return jsonResponse({ version: "test", tag: null, cadenceMs: 2000 });
      if (url.includes("/api/v1/models")) return jsonResponse({ page: 1, pageSize: 25, total: 0, models: [] });
      if (url.includes("/api/v1/setups")) return jsonResponse({ setups: [] });
      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetchStub);
    liveMock.connected.value = true;
    liveMock.hubStatus.value = DEGRADED_STATUS;
    window.location.hash = "#/";
    const App = (await import("../src/App.vue")).default;
    const w = mount(App, {
      global: {
        stubs: {
          OverviewView: true,
          TelemetryDrawer: true,
          TransfersDock: true,
          PowerDock: true,
          NodeModal: true,
        },
      },
    });
    await flushPromises();

    expect(w.find(".health-banner").text()).toContain("Database unavailable");
    expect(w.text()).toContain("Degraded · database unavailable");
    const urls = fetchStub.mock.calls.map(([input]) => String(input));
    expect(urls.some((u) => u.includes("/api/v1/models"))).toBe(false);
    expect(urls.some((u) => u.includes("/api/v1/setups"))).toBe(false);
    expect(urls.some((u) => u.includes("/api/v1/health/thresholds"))).toBe(false);
    expect(urls.some((u) => u.includes("/api/v1/settings/energy-cost"))).toBe(false);
    expect(urls.some((u) => u.includes("/api/v1/health/findings"))).toBe(false);

    liveMock.hubStatus.value = READY_STATUS;
    await flushPromises();
    const after = fetchStub.mock.calls.map(([input]) => String(input));
    expect(after.some((u) => u.includes("/api/v1/models"))).toBe(true);
    expect(after.some((u) => u.includes("/api/v1/setups"))).toBe(true);
    expect(after.some((u) => u.includes("/api/v1/health/thresholds"))).toBe(true);
    expect(after.some((u) => u.includes("/api/v1/settings/energy-cost"))).toBe(true);
    expect(w.find(".health-banner").exists()).toBe(false);
    expect(w.text()).toContain("Live");
    w.unmount();
  });

  it("uses the no-database shell label for no-database mode", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ version: "test", tag: null })));
    liveMock.connected.value = true;
    liveMock.hubStatus.value = NO_DB_STATUS;
    const App = (await import("../src/App.vue")).default;
    const w = mount(App, {
      global: { stubs: { OverviewView: true, TelemetryDrawer: true, TransfersDock: true, PowerDock: true, NodeModal: true } },
    });
    await flushPromises();
    expect(w.text()).toContain("No database configured");
    expect(w.text()).not.toContain("Live");
    w.unmount();
  });
});

describe("poll suppression while not ready (IR-373)", () => {
  it("suppresses every Overview poller until ready and resumes afterwards", async () => {
    vi.useFakeTimers();
    const fetchStub = overviewFetchStub();
    vi.stubGlobal("fetch", fetchStub);
    liveMock.hubStatus.value = DEGRADED_STATUS;
    const w = mount(OverviewView);
    await flushPromises();
    expect(fetchStub).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(65_000);
    expect(fetchStub).not.toHaveBeenCalled();

    liveMock.hubStatus.value = READY_STATUS;
    await flushPromises();
    expect(fetchStub.mock.calls.length).toBeGreaterThan(0);
    const callsAfterReady = fetchStub.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchStub.mock.calls.length).toBeGreaterThan(callsAfterReady);
    w.unmount();
  });

  it("suppresses ServeView's 2.5 s poll until ready and resumes afterwards", async () => {
    vi.useFakeTimers();
    const fetchStub = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/v1/nodes")) return jsonResponse([]);
      if (url.includes("/api/v1/setups")) return jsonResponse({ setups: [] });
      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetchStub);
    liveMock.hubStatus.value = DEGRADED_STATUS;
    const w = mount(ServeView, { props: { route: { recipeJob: null } } } as never);
    await flushPromises();
    expect(fetchStub).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchStub).not.toHaveBeenCalled();

    liveMock.hubStatus.value = READY_STATUS;
    await flushPromises();
    const urls = fetchStub.mock.calls.map(([input]) => String(input));
    expect(urls.some((u) => u.includes("/api/v1/nodes"))).toBe(true);
    expect(urls.some((u) => u.includes("/api/v1/setups"))).toBe(true);
    const callsAfterReady = fetchStub.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchStub.mock.calls.length).toBeGreaterThan(callsAfterReady);
    w.unmount();
  });

  it("hides Settings sections while degraded and mounts them on ready", async () => {
    window.location.hash = "#/settings/hub";
    liveMock.hubStatus.value = DEGRADED_STATUS;
    const w = shallowMount(SettingsView, { props: { section: "hub" } });
    expect(w.html()).not.toContain("hub-access-section-stub");
    expect(w.text()).toContain("Hub settings are unavailable");

    liveMock.hubStatus.value = READY_STATUS;
    await flushPromises();
    expect(w.html()).toContain("hub-access-section-stub");
    w.unmount();
  });

  it("does not duplicate the database-unavailable row while degraded", async () => {
    vi.stubGlobal("fetch", overviewFetchStub());
    liveMock.hubStatus.value = DEGRADED_STATUS;
    liveMock.findings.value = [dbUnavailableFinding];
    const w = mount(OverviewView);
    await flushPromises();
    expect(w.find(".health-banner").exists()).toBe(false);

    liveMock.hubStatus.value = READY_STATUS;
    await flushPromises();
    expect(w.find(".health-banner").exists()).toBe(true);
    w.unmount();
  });
});

describe("NodeDetail degraded navigation (IR-373)", () => {
  it("clears the previous node's data when navigating while not ready", async () => {
    const A = "11111111-1111-4111-8111-111111111111";
    const B = "22222222-2222-4222-8222-222222222222";
    const node = (id: string, name: string) => nodeInfoSchema.parse({
      id,
      name,
      kind: "spark",
      role: "worker",
      host: `${name.toLowerCase()}.lan`,
      enabled: true,
      agentVersion: "0.7.0",
      online: true,
      lastSeenAt: new Date().toISOString(),
      sortOrder: 0,
      llmPorts: [],
      nasRoot: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    (liveMock.nodes as Map<string, unknown>).set(A, node(A, "DGX-A"));
    (liveMock.nodes as Map<string, unknown>).set(B, node(B, "DGX-B"));
    liveMock.hubStatus.value = READY_STATUS;

    const fetchStub = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      let body: unknown = {};
      if (url.includes("/history")) body = { granularity: "hour", points: [] };
      else if (url.endsWith("/clocks")) body = {
        gpus: [],
        cpu: {
          capMHz: 2000,
          policies: [{ cpus: [0], minKHz: 1_000_000, maxKHz: 3_000_000, curMaxKHz: 2_000_000 }],
        },
      };
      else if (url.includes("/models")) body = { report: null, updatedAt: new Date().toISOString() };
      else if (url.includes("/versions")) body = { agentVersion: "0.6.0", pin: "pinned-sha", versions: null, drift: [], updatedAt: new Date().toISOString() };
      else if (url.includes("/api/v1/updates")) body = { baseline: null, nodes: [] };
      else if (url.includes("/health/findings")) body = { findings: [] };
      else if (url.includes("/cleanup")) body = { latestAudit: null, history: [], prevention: { weeklySafePass: false, logRotationApplied: false } };
      else if (url.includes("/api/v1/llm")) body = {};
      else if (["/setups", "/nodes", "/jobs", "/quants", "/api/v1/bench"].some((e) => url.includes(e))) body = [];
      return jsonResponse(body);
    });
    vi.stubGlobal("fetch", fetchStub);

    const { default: NodeDetail } = await import("../src/components/NodeDetail.vue");
    const w = mount(NodeDetail as never, { props: { nodeId: A } } as never);
    await vi.waitFor(() => expect(w.text()).toContain("modelctl pin"));
    expect(w.text()).toContain("pinned-sha");
    expect(w.text()).toContain("DGX-A");

    liveMock.hubStatus.value = DEGRADED_STATUS;
    await flushPromises();
    await w.setProps({ nodeId: B } as never);
    await flushPromises();
    const text = w.text();
    expect(text).toContain("DGX-B");
    expect(text).not.toContain("modelctl pin");
    expect(text).not.toContain("pinned-sha");
    w.unmount();
  });
});
