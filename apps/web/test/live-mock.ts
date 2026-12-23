import { computed, reactive, ref } from "vue";
import type { HubStatus } from "@irori/core";

/**
 * IRI-084: complete live-store fake for view mounts — the shape mirrors
 * createLiveStore's public members (reactive maps + refs) so every view's
 * setup body runs without the SSE singleton.
 */
interface MockNode { id: string; name: string; online: boolean; role?: string; kind?: string; agentVersion?: string }

export const liveMock: {
  nodes: Map<string, MockNode>;
  snapshots: Map<string, unknown>;
  snapshotAt: Map<string, number>;
  jobs: Map<string, unknown>;
  llm: Map<string, unknown>;
  llmHistory: Map<string, unknown[]>;
  llmLive: Map<string, unknown>;
  netRates: Map<string, unknown>;
  netTestPulse: { value: unknown };
  events: { value: unknown[] };
  usageLatest: { value: unknown[] };
  findings: { value: unknown[] };
  hubStatus: { value: HubStatus | null };
  hubReady: { value: boolean };
  lastEventAgeMs: { value: number | null };
  connected: { value: boolean };
  sortedNodes: { value: MockNode[] };
  getLlm: (nodeId: string) => unknown;
  getLlmHistory: (nodeId: string) => unknown[];
  seedLlmHistory: (nodeId: string, entries: unknown[]) => void;
  getLlmLive: (nodeId: string) => unknown;
  refreshNodes: () => Promise<void>;
  refreshJobs: () => Promise<void>;
  refreshFindings: () => Promise<void>;
  refreshHubStatus: () => Promise<void>;
  init: () => Promise<void>;
  stop: () => void;
  on: () => () => void;
  off: () => void;
  send: () => void;
} = {
  nodes: reactive(new Map()),
  snapshots: reactive(new Map()),
  snapshotAt: reactive(new Map()),
  jobs: reactive(new Map()),
  llm: reactive(new Map()),
  llmHistory: reactive(new Map()),
  llmLive: reactive(new Map()),
  netRates: reactive(new Map()),
  netTestPulse: ref(null),
  events: ref([]),
  usageLatest: ref([]),
  findings: ref([]),
  hubStatus: ref<HubStatus | null>(null),
  hubReady: computed(() => liveMock.hubStatus.value === null || liveMock.hubStatus.value.ready),
  lastEventAgeMs: ref(null),
  connected: ref(false),
  sortedNodes: computed(() =>
    [...(liveMock.nodes as Map<string, MockNode>)]
      .map(([, n]) => n)
      .sort((a, b) => a.name.localeCompare(b.name)),
  ),
  getLlm: (nodeId: string) => liveMock.llm.get(nodeId),
  getLlmHistory: (nodeId: string) => liveMock.llmHistory.get(nodeId) ?? [],
  seedLlmHistory: (nodeId: string, entries: unknown[]) => {
    const byTime = new Map<number, unknown>();
    const remember = (entry: unknown): void => {
      if (typeof entry !== "object" || entry === null || !("serverTimeMs" in entry)) return;
      const t = entry.serverTimeMs;
      if (typeof t === "number") byTime.set(t, entry);
    };
    for (const entry of liveMock.llmHistory.get(nodeId) ?? []) remember(entry);
    for (const entry of entries) remember(entry);
    liveMock.llmHistory.set(
      nodeId,
      [...byTime.entries()].sort((a, b) => a[0] - b[0]).map(([, entry]) => entry),
    );
  },
  getLlmLive: (nodeId: string) => liveMock.llmLive.get(nodeId),
  refreshNodes: async () => {},
  refreshJobs: async () => {},
  refreshFindings: async () => {},
  refreshHubStatus: async () => {},
  init: async () => {},
  stop: () => {},
  on: () => () => {},
  off: () => {},
  send: () => {},
};
