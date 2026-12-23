import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HealthFinding, HubStatus, NodeInfo } from "@irori/core";
import { createLiveStore } from "../src/live";
import { feedLines } from "../src/overview";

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

function nodeFixture(overrides: Partial<NodeInfo> = {}): NodeInfo {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    name: "spark2",
    kind: "spark",
    role: "worker",
    host: "10.50.50.21",
    enabled: true,
    agentVersion: "0.1.0",
    online: false,
    lastSeenAt: null,
    sortOrder: 1,
    llmPorts: [],
    nasRoot: null,
    cacheUser: null,
    wolMac: null,
    gpuClockCapMHz: null,
    gpuClockCapPersistent: false,
    cpuClockCapMHz: null,
    cpuClockCapPersistent: false,
    bundle: { running: null, expected: null, state: "unknown" },
    createdAt: "2026-10-16T09:00:00.000Z",
    updatedAt: "2026-10-17T12:00:00.000Z",
    ...overrides,
  };
}

const SNAPSHOT_FIXTURE = {
  schemaVersion: 1,
  agentVersion: "0.1.0",
  hostname: "spark2",
  transport: "ws",
  timestampMs: 1_760_000_000_000,
  cpu: { model: "GB10", cores: 20, usagePct: 18, tempC: 62, packagePowerW: 41 },
  memory: { totalBytes: 127 * 2 ** 30, usedBytes: 96 * 2 ** 30 },
  gpus: [
    {
      index: 0,
      name: "NVIDIA GB10",
      uuid: null,
      usagePct: 34,
      tempC: 61,
      memUsedBytes: 42 * 2 ** 30,
      memTotalBytes: 127 * 2 ** 30,
      powerW: 74,
      powerLimitW: null,
      smClockMHz: null,
      smClockMaxMHz: null,
      throttleReasons: [],
      processes: [],
    },
  ],
};

/** Minimal EventSource double: captures handlers, emits on demand. */
class MockEventSource {
  static instances: MockEventSource[] = [];
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSED = 2;
  readyState: number = 1;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  constructor(public url: string) {
    MockEventSource.instances.push(this);
  }
  open(): void {
    this.onopen?.();
  }
  emit(data: string): void {
    this.onmessage?.({ data });
  }
  error(): void {
    this.onerror?.();
  }
  close(): void {
    this.closed = true;
    this.readyState = 2;
  }
}

async function startedStore(nodes: NodeInfo[]) {
  const fetchNodesFn = vi.fn(async () => nodes);
  const store = createLiveStore({
    fetchNodesFn,
    fetchHealthFindingsFn: async () => [],
    fetchRecentJobsFn: async () => [],
    fetchHubStatusFn: async () => READY_STATUS,
    EventSourceCtor: MockEventSource as unknown as typeof EventSource,
  });
  await store.init();
  const es = MockEventSource.instances.at(-1)!;
  return { store, fetchNodesFn, es };
}

beforeEach(() => {
  MockEventSource.instances = [];
});

afterEach(() => {
  vi.useRealTimers();
});

const findingFixture: HealthFinding = {
  nodeId: "",
  ruleId: "11111111-1111-4111-8111-111111111111",
  metric: "db_unavailable",
  severity: "critical",
  summary: "Database unavailable: 1 eq 1",
  since: "2026-11-11T09:00:00.000Z",
};

describe("health findings (IR-203)", () => {
  it("boot-fetches findings and re-fetches throttled on health transitions", async () => {
    let delayMs = 0;
    let calls = 0;
    const fetchHealthFindingsFn = vi.fn(async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, delayMs));
      return [findingFixture];
    });
    const store = createLiveStore({
      fetchNodesFn: async () => [],
      fetchRecentJobsFn: async () => [],
      fetchHealthFindingsFn,
      fetchHubStatusFn: async () => READY_STATUS,
      EventSourceCtor: MockEventSource as unknown as typeof EventSource,
    });
    await store.init();
    expect(fetchHealthFindingsFn).toHaveBeenCalledTimes(1); // boot fetch
    expect(store.findings.value).toEqual([findingFixture]);

    const es = MockEventSource.instances.at(-1)!;
    // One health frame → exactly one throttled re-fetch.
    es.emit(JSON.stringify({ type: "health", serverTimeMs: 1, nodeId: null, ruleId: findingFixture.ruleId, ruleName: "Database unavailable", metric: "db_unavailable", severity: "critical", state: "open", summary: "x" }));
    await vi.waitFor(() => expect(fetchHealthFindingsFn).toHaveBeenCalledTimes(2));

    // A burst of transitions emitted synchronously all land in the first
    // fetch's in-flight window and coalesce into ONE queued re-fetch.
    delayMs = 25;
    for (let i = 0; i < 3; i++) {
      es.emit(JSON.stringify({ type: "health", serverTimeMs: 2 + i, nodeId: null, ruleId: findingFixture.ruleId, ruleName: "Hub disk warn", metric: "hub_disk_pct", severity: "warn", state: "open", summary: "y" }));
    }
    await vi.waitFor(() => expect(fetchHealthFindingsFn).toHaveBeenCalledTimes(3));
    await new Promise((r) => setTimeout(r, 60)); // let any runaway re-fetch land
    expect(fetchHealthFindingsFn).toHaveBeenCalledTimes(3);
    // A later transition still triggers a fresh re-fetch (the queue drains).
    delayMs = 0;
    es.emit(JSON.stringify({ type: "health", serverTimeMs: 9, nodeId: null, ruleId: findingFixture.ruleId, ruleName: "Hub disk warn", metric: "hub_disk_pct", severity: "warn", state: "clear", summary: "y" }));
    await vi.waitFor(() => expect(fetchHealthFindingsFn).toHaveBeenCalledTimes(4));
    expect(store.findings.value).toEqual([findingFixture]);
  });

  it("keeps the last list and never throws when the findings GET fails", async () => {
    const fetchHealthFindingsFn = vi.fn(async () => [findingFixture]);
    const store = createLiveStore({
      fetchNodesFn: async () => [],
      fetchRecentJobsFn: async () => [],
      fetchHealthFindingsFn,
      fetchHubStatusFn: async () => READY_STATUS,
      EventSourceCtor: MockEventSource as unknown as typeof EventSource,
    });
    await store.init();
    expect(store.findings.value).toHaveLength(1);

    fetchHealthFindingsFn.mockRejectedValueOnce(new Error("HTTP 503"));
    store.ingest(JSON.stringify({ type: "health", serverTimeMs: 1, nodeId: null, ruleId: findingFixture.ruleId, ruleName: "Database unavailable", metric: "db_unavailable", severity: "critical", state: "clear", summary: "x" }));
    await vi.waitFor(() => expect(fetchHealthFindingsFn).toHaveBeenCalledTimes(2));
    expect(store.findings.value).toEqual([findingFixture]); // stale list kept
  });
});

describe("createLiveStore", () => {
  it("streams throttled setup-log frames into the feed ring (IR-147)", async () => {
    const { store, es } = await startedStore([nodeFixture()]);
    const before = store.events.value.length;
    es.emit(JSON.stringify({ type: "setup-log", serverTimeMs: 11, setupId: "00000000-0000-4000-8000-000000000010", nodeId: nodeFixture().id, name: "glm-main", line: "loading weights shard 3/4" }));
    expect(store.events.value.length).toBe(before + 1);
    const last = store.events.value.at(-1);
    expect(last).toMatchObject({ type: "setup-log", name: "glm-main", line: "loading weights shard 3/4" });
    // The renderer path the ticket proved unreachable (overview.feedLines)
    // now has a line to render.
    expect(feedLines(store.events.value, (id) => (id === nodeFixture().id ? "spark2" : id))).toEqual(
      expect.arrayContaining([{ t: 11, text: "spark2 · glm-main: loading weights shard 3/4" }]),
    );
    store.stop();
  });

  it("bounds setup-log frames so they cannot evict setup-state from the shared ring (review fix)", async () => {
    const { store, es } = await startedStore([nodeFixture()]);
    const setupId = "00000000-0000-4000-8000-000000000010";
    es.emit(JSON.stringify({ type: "setup-state", serverTimeMs: 5, setupId, status: "starting", health: null, lastError: null }));
    // IR-148 lets the hub send ~10 lines/s while a setup is starting; the ring
    // is shared, so unbounded log frames must not push setup-state (which the
    // Serve instant-chip overlay reads), thermal or job frames out of it.
    for (let i = 0; i < 80; i++) {
      es.emit(JSON.stringify({ type: "setup-log", serverTimeMs: 100 + i, setupId, nodeId: nodeFixture().id, name: "glm-main", line: "line " + i }));
    }
    const ring = store.events.value;
    expect(ring.filter((e) => e.type === "setup-log").length).toBeLessThanOrEqual(50);
    expect(ring.some((e) => e.type === "setup-state")).toBe(true);
    expect(ring.filter((e) => e.type === "setup-log").at(-1)).toMatchObject({ line: "line 79" });
    store.stop();
  });

  it("seeds the registry from REST and opens /api/v1/events", async () => {
    const { store, fetchNodesFn, es } = await startedStore([nodeFixture()]);
    expect(fetchNodesFn).toHaveBeenCalled();
    expect(store.sortedNodes.value.map((n) => n.name)).toEqual(["spark2"]);
    expect(es.url).toBe("/api/v1/events");
    store.stop();
  });

  it("applies snapshot events into the snapshots map", async () => {
    const { store, es } = await startedStore([nodeFixture()]);
    es.emit(JSON.stringify({ type: "snapshot", serverTimeMs: 1, nodeId: nodeFixture().id, snapshot: SNAPSHOT_FIXTURE }));
    expect(store.snapshots.get(nodeFixture().id)?.cpu.usagePct).toBe(18);
    expect(store.lastEventAgeMs.value).toBe(0);
    store.stop();
  });

  it("adopts the agent version from a snapshot when unknown", async () => {
    const { store, es } = await startedStore([nodeFixture({ agentVersion: null })]);
    es.emit(JSON.stringify({ type: "snapshot", serverTimeMs: 1, nodeId: nodeFixture().id, snapshot: SNAPSHOT_FIXTURE }));
    expect(store.nodes.get(nodeFixture().id)?.agentVersion).toBe("0.1.0");
    store.stop();
  });

  it("flips node.online from status events and ignores unknown node ids", async () => {
    const known = "00000000-0000-4000-8000-000000000001";
    const unknown = "00000000-0000-4000-8000-000000000099";
    const { store, es } = await startedStore([nodeFixture({ id: known })]);

    es.emit(JSON.stringify({ type: "node-online", serverTimeMs: 1, nodeId: unknown, agentVersion: null }));
    es.emit(JSON.stringify({ type: "node-online", serverTimeMs: 2, nodeId: known, agentVersion: "0.2.0" }));
    expect(store.nodes.get(known)?.online).toBe(true);
    expect(store.nodes.get(known)?.agentVersion).toBe("0.2.0");
    expect(store.nodes.size).toBe(1);

    es.emit(JSON.stringify({ type: "node-offline", serverTimeMs: 3, nodeId: known, agentVersion: null }));
    expect(store.nodes.get(known)?.online).toBe(false);
    store.stop();
  });

  it("tracks event age through the tick and ignores malformed frames", async () => {
    vi.useFakeTimers();
    const { store, es } = await startedStore([nodeFixture()]);

    es.emit("not json");
    es.emit(JSON.stringify({ type: "nope" }));
    expect(store.lastEventAgeMs.value).toBe(null);

    es.emit(JSON.stringify({ type: "heartbeat", serverTimeMs: 1 }));
    expect(store.lastEventAgeMs.value).toBe(0);

    vi.advanceTimersByTime(5000);
    expect(store.lastEventAgeMs.value).toBe(5000);
    store.stop();
  });

  it("sorts by sortOrder then name, and re-fetches on SSE reconnect", async () => {
    const b = nodeFixture({ id: "00000000-0000-4000-8000-000000000002", name: "b", sortOrder: 1 });
    const a = nodeFixture({ id: "00000000-0000-4000-8000-000000000003", name: "a", sortOrder: 1 });
    const { store, es, fetchNodesFn } = await startedStore([b, a]);
    expect(store.sortedNodes.value.map((n) => n.name)).toEqual(["a", "b"]);

    const calls = fetchNodesFn.mock.calls.length;
    es.open(); // first open follows the boot seed; no duplicate fetch
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(fetchNodesFn.mock.calls.length).toBe(calls);
    expect(store.connected.value).toBe(true);

    es.error();
    expect(store.connected.value).toBe(false);
    es.open(); // reconnect reconciles frames missed while disconnected
    await vi.waitFor(() => expect(fetchNodesFn.mock.calls.length).toBe(calls + 1));
    store.stop();
  });

  it("ingests llm events into the llm store", async () => {
    const { store, es } = await startedStore([nodeFixture()]);
    es.emit(JSON.stringify({
      type: "llm",
      serverTimeMs: 1_760_000_000_000,
      nodeId: nodeFixture().id,
      ports: [
        {
          port: 8000,
          backend: "exl3",
          detected: true,
          model: "GLM-5.3-Flash-EXL3",
          decodeTps: 142.3,
          probedAtMs: 1_760_000_000_000,
        },
        { port: 8001, backend: "unknown", detected: false, probedAtMs: 1_760_000_000_000 },
      ],
    }));
    const entry = store.getLlm(nodeFixture().id);
    expect(entry).not.toBeNull();
    expect(entry?.ports).toHaveLength(2);
    expect(entry?.ports[0]).toMatchObject({ port: 8000, backend: "exl3", decodeTps: 142.3 });
    expect(entry?.updatedAt).toBe(new Date(1_760_000_000_000).toISOString());
    expect(store.lastEventAgeMs.value).toBe(0);
    store.stop();
  });

  it("keeps a bounded llm ring and seeds it (IR-331)", async () => {
    const { store, es } = await startedStore([nodeFixture()]);
    for (const t of [1000, 2000]) {
      es.emit(JSON.stringify({ type: "llm", serverTimeMs: t, nodeId: nodeFixture().id, ports: [] }));
    }
    expect(store.getLlmHistory(nodeFixture().id).map((e) => e.serverTimeMs)).toEqual([1000, 2000]);
    store.seedLlmHistory(nodeFixture().id, [
      { serverTimeMs: 3000, ports: [], updatedAt: new Date(3000).toISOString() },
    ]);
    expect(store.getLlmHistory(nodeFixture().id).map((e) => e.serverTimeMs)).toEqual([1000, 2000, 3000]);
    store.stop();
  });

  it("keeps the full 30 m of ring entries the hero's 30 m tier needs (IR-335)", async () => {
    const { store, es } = await startedStore([nodeFixture()]);
    for (let t = 1; t <= 905; t++) {
      es.emit(JSON.stringify({ type: "llm", serverTimeMs: t, nodeId: nodeFixture().id, ports: [] }));
    }
    const ring = store.getLlmHistory(nodeFixture().id);
    expect(ring).toHaveLength(900);
    expect(ring[0]!.serverTimeMs).toBe(6);
    expect(ring[899]!.serverTimeMs).toBe(905);
    store.stop();
  });

  it("keeps the previous llm entry when a frame is malformed", async () => {
    const { store, es } = await startedStore([nodeFixture()]);
    es.emit(JSON.stringify({
      type: "llm",
      serverTimeMs: 1,
      nodeId: nodeFixture().id,
      ports: [],
    }));
    expect(store.getLlm(nodeFixture().id)?.ports).toEqual([]);

    es.emit(JSON.stringify({
      type: "llm",
      serverTimeMs: 2,
      nodeId: nodeFixture().id,
      ports: [{ port: 8000, backend: "not-a-backend", detected: true }],
    }));
    expect(store.getLlm(nodeFixture().id)?.ports).toEqual([]);
    store.stop();
  });

  it("stores llm frames for nodes the registry does not know yet", async () => {
    const unknown = "00000000-0000-4000-8000-000000000099";
    const { store, es } = await startedStore([nodeFixture()]);
    es.emit(JSON.stringify({
      type: "llm",
      serverTimeMs: 3,
      nodeId: unknown,
      ports: [{ port: 8081, backend: "tensorfold", detected: true, probedAtMs: 3 }],
    }));
    expect(store.getLlm(unknown)?.ports[0]).toMatchObject({ port: 8081, backend: "tensorfold" });
    store.stop();
  });

  it("ingests llm-live frames into the live store (IR-326)", async () => {
    const { store, es } = await startedStore([nodeFixture()]);
    es.emit(JSON.stringify({
      type: "llm-live",
      serverTimeMs: 1_760_000_000_000,
      nodeId: nodeFixture().id,
      ports: [{
        port: 8081,
        windowSec: 60,
        inFlight: 2,
        requests: 9,
        errors: 0,
        timedRequests: 9,
        decodeRequests: 9,
        prefillRequests: 2,
        decodeTpsPerStream: 112.4,
        decodeTpsTotal: 118.9,
        ttftP50Ms: 400,
        ttftP95Ms: 900,
        prefillTps: 8360,
      }],
    }));
    const entry = store.getLlmLive(nodeFixture().id);
    expect(entry?.ports[0]).toMatchObject({ port: 8081, inFlight: 2, decodeTpsTotal: 118.9, prefillTps: 8360 });
    expect(entry?.updatedAt).toBe(new Date(1_760_000_000_000).toISOString());
    store.stop();
  });

  it("seeds a 503 /readyz as degraded and skips store-backed fetches until hub-status is ready (IR-372/373)", async () => {
    const fetchNodesFn = vi.fn(async () => [nodeFixture()]);
    const fetchHealthFindingsFn = vi.fn(async () => [findingFixture]);
    const fetchRecentJobsFn = vi.fn(async () => []);
    const fetchHubStatusFn = vi.fn(async () => DEGRADED_STATUS);
    const store = createLiveStore({
      fetchNodesFn,
      fetchHealthFindingsFn,
      fetchRecentJobsFn,
      fetchHubStatusFn,
      fetchEventsRecentFn: async () => [],
      EventSourceCtor: MockEventSource as unknown as typeof EventSource,
    });
    await store.init();
    expect(store.hubStatus.value).toEqual(DEGRADED_STATUS);
    expect(store.hubReady.value).toBe(false);
    expect(fetchNodesFn).not.toHaveBeenCalled();
    expect(fetchHealthFindingsFn).not.toHaveBeenCalled();
    expect(fetchRecentJobsFn).not.toHaveBeenCalled();

    const es = MockEventSource.instances.at(-1)!;
    es.emit(JSON.stringify({ type: "hub-status", serverTimeMs: 10, ...READY_STATUS }));
    expect(store.hubStatus.value).toEqual(READY_STATUS);
    expect(store.hubReady.value).toBe(true);
    await vi.waitFor(() => expect(fetchNodesFn).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(fetchHealthFindingsFn).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(fetchRecentJobsFn).toHaveBeenCalledTimes(1));
    // hub-status is a status frame, never a feed-ring event.
    expect(store.events.value.some((e) => e.type === "hub-status")).toBe(false);
    store.stop();
  });

  it("blocks store refreshes again on a post-boot outage and re-seeds on recovery (IR-373)", async () => {
    const fetchNodesFn = vi.fn(async () => [nodeFixture()]);
    const fetchHealthFindingsFn = vi.fn(async () => []);
    const fetchRecentJobsFn = vi.fn(async () => []);
    const store = createLiveStore({
      fetchNodesFn,
      fetchHealthFindingsFn,
      fetchRecentJobsFn,
      fetchHubStatusFn: async () => READY_STATUS,
      fetchEventsRecentFn: async () => [],
      EventSourceCtor: MockEventSource as unknown as typeof EventSource,
    });
    await store.init();
    expect(store.hubReady.value).toBe(true);
    const nodeCalls = fetchNodesFn.mock.calls.length;
    const findingCalls = fetchHealthFindingsFn.mock.calls.length;
    const es = MockEventSource.instances.at(-1)!;

    es.emit(JSON.stringify({ type: "hub-status", serverTimeMs: 20, ...DEGRADED_STATUS }));
    expect(store.hubReady.value).toBe(false);
    await store.refreshNodes();
    await store.refreshFindings();
    expect(fetchNodesFn).toHaveBeenCalledTimes(nodeCalls);
    expect(fetchHealthFindingsFn).toHaveBeenCalledTimes(findingCalls);

    es.emit(JSON.stringify({ type: "hub-status", serverTimeMs: 30, ...READY_STATUS }));
    expect(store.hubReady.value).toBe(true);
    await vi.waitFor(() => expect(fetchNodesFn).toHaveBeenCalledTimes(nodeCalls + 1));
    await vi.waitFor(() => expect(fetchHealthFindingsFn).toHaveBeenCalledTimes(findingCalls + 1));
    store.stop();
  });

  it("treats /readyz 404 as a legacy hub (ready, no false degraded state) (IR-372/373)", async () => {
    const fetchNodesFn = vi.fn(async () => [nodeFixture()]);
    const fetchHealthFindingsFn = vi.fn(async () => []);
    const store = createLiveStore({
      fetchNodesFn,
      fetchHealthFindingsFn,
      fetchRecentJobsFn: async () => [],
      fetchHubStatusFn: async () => null,
      fetchEventsRecentFn: async () => [],
      EventSourceCtor: MockEventSource as unknown as typeof EventSource,
    });
    await store.init();
    expect(store.hubStatus.value).toBeNull();
    expect(store.hubReady.value).toBe(true);
    expect(fetchNodesFn).toHaveBeenCalledTimes(1);
    expect(fetchHealthFindingsFn).toHaveBeenCalledTimes(1);
    store.stop();
  });

  it("re-fetches /readyz on every SSE open and loads store data once ready (IR-373)", async () => {
    let current: HubStatus = DEGRADED_STATUS;
    const fetchNodesFn = vi.fn(async () => [nodeFixture()]);
    const fetchHealthFindingsFn = vi.fn(async () => []);
    const fetchHubStatusFn = vi.fn(async () => current);
    const store = createLiveStore({
      fetchNodesFn,
      fetchHealthFindingsFn,
      fetchRecentJobsFn: async () => [],
      fetchHubStatusFn,
      fetchEventsRecentFn: async () => [],
      EventSourceCtor: MockEventSource as unknown as typeof EventSource,
    });
    await store.init();
    expect(store.hubReady.value).toBe(false);
    const es = MockEventSource.instances.at(-1)!;
    es.open(); // first SSE open re-probes (still degraded)
    await vi.waitFor(() => expect(fetchHubStatusFn).toHaveBeenCalledTimes(2));
    expect(fetchNodesFn).not.toHaveBeenCalled();

    current = READY_STATUS;
    es.open(); // reconnect re-fetches /readyz and reloads store data
    await vi.waitFor(() => expect(store.hubReady.value).toBe(true));
    await vi.waitFor(() => expect(fetchNodesFn).toHaveBeenCalledTimes(1));
    expect(fetchHubStatusFn).toHaveBeenCalledTimes(3); // boot + first open + reconnect
    expect(fetchHealthFindingsFn).toHaveBeenCalledTimes(1);
    store.stop();
  });

  it("re-probes on first SSE open so a transition before subscribe is not lost (IR-373)", async () => {
    let current: HubStatus = DEGRADED_STATUS;
    const fetchNodesFn = vi.fn(async () => [nodeFixture()]);
    const fetchHealthFindingsFn = vi.fn(async () => []);
    const fetchRecentJobsFn = vi.fn(async () => []);
    const fetchHubStatusFn = vi.fn(async () => current);
    const store = createLiveStore({
      fetchNodesFn,
      fetchHealthFindingsFn,
      fetchRecentJobsFn,
      fetchHubStatusFn,
      fetchEventsRecentFn: async () => [],
      EventSourceCtor: MockEventSource as unknown as typeof EventSource,
    });
    await store.init();
    expect(store.hubReady.value).toBe(false);

    // Boot wiring finishes after the boot /readyz snapshot but before the SSE
    // handshake; the ready transition frame is not replayed.
    current = READY_STATUS;
    const es = MockEventSource.instances.at(-1)!;
    es.open();
    await vi.waitFor(() => expect(store.hubReady.value).toBe(true));
    await vi.waitFor(() => expect(fetchNodesFn).toHaveBeenCalledTimes(1));
    expect(fetchHealthFindingsFn).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(fetchRecentJobsFn).toHaveBeenCalledTimes(1));
    store.stop();
  });

  it("ignores a stale /readyz response that resolves after a newer hub-status frame (IR-373)", async () => {
    let resolveProbe: ((status: HubStatus) => void) | undefined;
    const fetchNodesFn = vi.fn(async () => [nodeFixture()]);
    const fetchHealthFindingsFn = vi.fn(async () => []);
    const fetchRecentJobsFn = vi.fn(async () => []);
    const fetchHubStatusFn = vi
      .fn()
      .mockResolvedValueOnce(DEGRADED_STATUS)
      .mockImplementationOnce(() => new Promise<HubStatus>((resolve) => { resolveProbe = resolve; }));
    const store = createLiveStore({
      fetchNodesFn,
      fetchHealthFindingsFn,
      fetchRecentJobsFn,
      fetchHubStatusFn,
      fetchEventsRecentFn: async () => [],
      EventSourceCtor: MockEventSource as unknown as typeof EventSource,
    });
    await store.init();
    const es = MockEventSource.instances.at(-1)!;
    es.open();
    await vi.waitFor(() => expect(fetchHubStatusFn).toHaveBeenCalledTimes(2));
    es.emit(JSON.stringify({ type: "hub-status", serverTimeMs: 10, ...READY_STATUS }));
    expect(store.hubReady.value).toBe(true);
    await vi.waitFor(() => expect(fetchNodesFn).toHaveBeenCalledTimes(1));

    resolveProbe!(DEGRADED_STATUS);
    await Promise.resolve();
    await Promise.resolve();
    expect(store.hubReady.value).toBe(true);
    expect(fetchNodesFn).toHaveBeenCalledTimes(1);
    store.stop();
  });

  it("retries a failed boot store seed on the first SSE open (IR-373)", async () => {
    let failNodes = true;
    const fetchNodesFn = vi.fn(async () => {
      if (failNodes) {
        failNodes = false;
        throw new Error("transient node fetch failure");
      }
      return [nodeFixture()];
    });
    const fetchHealthFindingsFn = vi.fn(async () => []);
    const fetchRecentJobsFn = vi.fn(async () => []);
    const fetchHubStatusFn = vi.fn(async () => READY_STATUS);
    const store = createLiveStore({
      fetchNodesFn,
      fetchHealthFindingsFn,
      fetchRecentJobsFn,
      fetchHubStatusFn,
      fetchEventsRecentFn: async () => [],
      EventSourceCtor: MockEventSource as unknown as typeof EventSource,
    });
    await store.init();
    expect(store.hubReady.value).toBe(true);
    expect(fetchNodesFn).toHaveBeenCalledTimes(1);
    expect(store.nodes.size).toBe(0);

    const es = MockEventSource.instances.at(-1)!;
    es.open();
    await vi.waitFor(() => expect(fetchNodesFn).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(store.nodes.size).toBe(1));
    expect(fetchHealthFindingsFn).toHaveBeenCalledTimes(2);
    expect(fetchRecentJobsFn).toHaveBeenCalledTimes(2);
    store.stop();
  });

  it("does not double-fetch store data on the first SSE open when already ready (IR-373)", async () => {
    const fetchNodesFn = vi.fn(async () => [nodeFixture()]);
    const fetchHealthFindingsFn = vi.fn(async () => []);
    const fetchRecentJobsFn = vi.fn(async () => []);
    const fetchHubStatusFn = vi.fn(async () => READY_STATUS);
    const store = createLiveStore({
      fetchNodesFn,
      fetchHealthFindingsFn,
      fetchRecentJobsFn,
      fetchHubStatusFn,
      fetchEventsRecentFn: async () => [],
      EventSourceCtor: MockEventSource as unknown as typeof EventSource,
    });
    await store.init();
    expect(fetchNodesFn).toHaveBeenCalledTimes(1);
    expect(fetchHealthFindingsFn).toHaveBeenCalledTimes(1);
    expect(fetchRecentJobsFn).toHaveBeenCalledTimes(1);
    const es = MockEventSource.instances.at(-1)!;
    es.open();
    await vi.waitFor(() => expect(fetchHubStatusFn).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    await Promise.resolve();
    expect(fetchNodesFn).toHaveBeenCalledTimes(1);
    expect(fetchHealthFindingsFn).toHaveBeenCalledTimes(1);
    expect(fetchRecentJobsFn).toHaveBeenCalledTimes(1);
    store.stop();
  });

  it("keeps the previous live block when a frame is malformed (IR-326)", async () => {
    const { store, es } = await startedStore([nodeFixture()]);
    es.emit(JSON.stringify({
      type: "llm-live",
      serverTimeMs: 1,
      nodeId: nodeFixture().id,
      ports: [{ port: 8081, windowSec: 60, inFlight: 1, requests: 0, errors: 0, timedRequests: 0, decodeRequests: 0, prefillRequests: 0 }],
    }));
    expect(store.getLlmLive(nodeFixture().id)?.ports[0]?.inFlight).toBe(1);

    es.emit(JSON.stringify({
      type: "llm-live",
      serverTimeMs: 2,
      nodeId: nodeFixture().id,
      ports: [{ port: 8081, windowSec: 60, inFlight: -3, requests: 0, errors: 0, timedRequests: 0, decodeRequests: 0, prefillRequests: 0 }],
    }));
    expect(store.getLlmLive(nodeFixture().id)?.ports[0]?.inFlight).toBe(1);
    store.stop();
  });

  it("tracks job start, streams changed progress lines into the feed, and settles", async () => {
    const nodeId = nodeFixture().id;
    const jobId = "00000000-0000-4000-8000-000000000010";
    const { store, es } = await startedStore([nodeFixture()]);

    es.emit(JSON.stringify({ type: "job", serverTimeMs: 10, nodeId, jobId, kind: "sync-local", status: "running", exitCode: null, durationMs: null, params: { name: "glm-5.3-flash" } }));
    expect(store.jobs.get(jobId)).toMatchObject({ status: "running", kind: "sync-local" });
    // IR-121: frame params land in the live map for the feed label.
    expect(store.jobs.get(jobId)?.params).toEqual({ name: "glm-5.3-flash" });
    const feedAfterStart = store.events.value.length;

    // IR-102: a CHANGED progress line enters the feed ring (still ≤1/s per job).
    es.emit(JSON.stringify({ type: "job-progress", serverTimeMs: 11, nodeId, jobId, seq: 3, line: "1.2 GB/s" }));
    expect(store.jobs.get(jobId)?.lastLine).toBe("1.2 GB/s");
    expect(store.events.value.length).toBe(feedAfterStart + 1);

    // An identical repaint is deduped — the ring does not grow.
    es.emit(JSON.stringify({ type: "job-progress", serverTimeMs: 12, nodeId, jobId, seq: 4, line: "1.2 GB/s" }));
    expect(store.events.value.length).toBe(feedAfterStart + 1);

    // Unknown jobs (e.g. frames racing the seed) never enter the ring.
    es.emit(JSON.stringify({ type: "job-progress", serverTimeMs: 13, nodeId, jobId: "00000000-0000-4000-8000-000000000099", seq: 1, line: "orphan" }));
    expect(store.events.value.length).toBe(feedAfterStart + 1);

    es.emit(JSON.stringify({ type: "job", serverTimeMs: 14, nodeId, jobId, kind: "sync-local", status: "succeeded", exitCode: 0, durationMs: 2000 }));
    expect(store.jobs.get(jobId)?.status).toBe("succeeded");
    // IR-121: a frame without params keeps the earlier frame's params.
    expect(store.jobs.get(jobId)?.params).toEqual({ name: "glm-5.3-flash" });
    expect(store.jobs.get(jobId)?.lastLine).toBe("1.2 GB/s");
    // The lifecycle frame still rides the feed.
    expect(store.events.value.length).toBe(feedAfterStart + 2);
    store.stop();
  });

  it("stores parsed transfer progress from the job-progress frame (IR-131)", async () => {
    const nodeId = nodeFixture().id;
    const jobId = "00000000-0000-4000-8000-000000000011";
    const { store, es } = await startedStore([nodeFixture()]);
    es.emit(JSON.stringify({ type: "job", serverTimeMs: 10, nodeId, jobId, kind: "push", status: "running", exitCode: null, durationMs: null, params: { name: "glm", jobs: 1 } }));
    es.emit(JSON.stringify({ type: "job-progress", serverTimeMs: 11, nodeId, jobId, seq: 1, line: " 2,713,533  45%  1.00MB/s  0:00:03", progress: { bytes: 2_713_533, percent: 45, rateBytesPerSec: 1_048_576, etaSeconds: 3 } }));
    expect(store.jobs.get(jobId)?.progress).toEqual({ bytes: 2_713_533, percent: 45, rateBytesPerSec: 1_048_576, etaSeconds: 3 });
    // A raw-only frame (multi-stream hub) leaves the last parsed value alone.
    es.emit(JSON.stringify({ type: "job-progress", serverTimeMs: 12, nodeId, jobId, seq: 2, line: "another stream line" }));
    expect(store.jobs.get(jobId)?.progress).toEqual({ bytes: 2_713_533, percent: 45, rateBytesPerSec: 1_048_576, etaSeconds: 3 });
    store.stop();
  });
});
