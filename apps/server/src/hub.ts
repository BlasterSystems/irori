import type { IncomingMessage, Server } from "node:http";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import {
  agentMsgSchema,
  agentServerMsgSchema,
  isAgentSupported,
  MAX_USAGE_FRAME_BYTES,
  type AgentServerMsg,
  type BenchDoneMsg,
  type BenchProgressMsg,
  type GpuSnapshot,
  type HardwareSnapshot,
  type LogEvent,
  type SetupAckMsg,
  type SetupEventMsg,
  type SetupLogMsg,
  type SetupValidateResultMsg,
  type ClocksGetResultMsg,
  type ClocksSetResultMsg,
  type NodeShutdownAckMsg,
  type NodeRebootAckMsg,
  type WolSetResultMsg,
  type ScannedModel,
  type TransferProgress,
  type UsageRequest,
  type NetRatesMsg,
} from "@irori/core";
import { randomUUID } from "node:crypto";
import type { ActivityTracker } from "./activity.js";
import type { NodeStore } from "@irori/db";
import type { LlmStore } from "./llm-store.js";
import { nodeLlmAssignments } from "./llm-store.js";
import { isLoopbackHost } from "@irori/core";
import type { LlmRingEntry, Rings } from "./rings.js";
import type { SseHub } from "./sse.js";
import { log } from "./logger.js";

/** Drop-oldest cap for buffered DB writes (snapshots, llm probe passes, terminal job/bench frames). */
const MAX_PENDING_WRITES = 1000;

/**
 * GPU throttle-reason set changes between consecutive snapshots (IRI-013).
 * Compared as sorted sets (nvidia-smi ordering is not guaranteed); a card
 * seen for the first time produces no transition. Active reasons are
 * returned sorted so feed lines are deterministic.
 */
export function thermalTransitions(prev: GpuSnapshot[], next: GpuSnapshot[]): Array<{ gpuIndex: number; active: string[] }> {
  const out: Array<{ gpuIndex: number; active: string[] }> = [];
  for (const g of next) {
    const was = prev.find((p) => p.index === g.index);
    if (was === undefined) continue;
    const active = [...g.throttleReasons].sort();
    if (was.throttleReasons === undefined) continue;
    if ([...was.throttleReasons].sort().join("\u0000") === active.join("\u0000")) continue;
    out.push({ gpuIndex: g.index, active });
  }
  return out;
}
const DEFAULT_WRITE_FLUSH_MS = 5_000;
// IR-204 (ingest fix follow-up): node.lastSeenAt feeds the telemetry_gap_s
// rule (seed 15 s). A 30 s mark-seen throttle made a HEALTHY agent read as a
// ~30 s gap on every sweep — permanent false findings. 10 s keeps a healthy
// gap under the threshold while an agent that truly stops answering still
// trips it within one sweep.
const DEFAULT_MARK_SEEN_THROTTLE_MS = 10_000;
/** Probe cadence handed to agents: heads/standalone probe, workers detect-only. */
const LLM_PROBE_CADENCE_MS = 2_000;
const LLM_DETECT_CADENCE_MS = 10_000;

export interface AgentHubDeps {
  store: Pick<NodeStore, "get" | "verifyToken" | "markSeen" | "insertSnapshot">;
  llmStore: Pick<LlmStore, "insertLlmSnapshot">;
  rings: Rings;
  sse: Pick<SseHub, "send">;
  /** Resolved per hello/config-update so a settings change applies without restart. */
  getCadenceMs: () => number;
  serverVersion: string;
  /** Agent frame routing for the jobs subsystem + catalog cache (M4). */
  jobEvents: {
    onOutput: (nodeId: string, jobId: string, seq: number, line: string) => Promise<TransferProgress | null>;
    onDone: (nodeId: string, jobId: string, status: "succeeded" | "failed" | "canceled", exitCode: number | null) => Promise<void>;
    /** IR-131: the agent confirmed the process-group kill. */
    onCancelAck: (nodeId: string, jobId: string) => Promise<void>;
    onCatalog: (nodeId: string, source: "catalog" | "scan", entries: ScannedModel[]) => Promise<void>;
    /** IRI-012: fires on every authenticated hello — settles agent-update jobs. */
    onHello?: (nodeId: string, agentVersion: string) => Promise<unknown>;
    /** IR-131: settles running rows the freshly-connected agent no longer runs. */
    onOrphans?: (nodeId: string, activeJobs: Array<{ jobId: string }> | undefined) => Promise<unknown>;
  };
  /** Setup supervision frames (M5): acks, driver events, log lines. All are
   *  verified against the sending node so a rogue agent cannot forge frames
   *  for another node's setups. */
  setupEvents: {
    onAck(msg: SetupAckMsg, senderNodeId: string): Promise<void>;
    onEvent(msg: SetupEventMsg, senderNodeId: string): Promise<void>;
    onLog(msg: SetupLogMsg, senderNodeId: string): Promise<void>;
    onValidateResult(msg: SetupValidateResultMsg, senderNodeId: string): void;
  };
  /** Bench frames (M6): throttled progress + terminal results. */
  benchEvents: {
    onProgress(nodeId: string, runId: string, progress: BenchProgressMsg["progress"]): void;
    onDone(nodeId: string, runId: string, status: "completed" | "failed" | "canceled", result: unknown, error: string | null): Promise<void>;
  };
  /** Usage batches (M8): durable insert; false when the DB is unavailable (no ack). */
  usageEvents: {
    onBatch(nodeId: string, events: UsageRequest[]): Promise<boolean>;
  };
  /** Durable log batches (IRI-078): insert + drop-counter fold; returns the
   *  store outcome so the hub acks ids and pulses the Logs view. */
  logEvents?: {
    onBatch(nodeId: string, events: LogEvent[], dropped: number): Promise<{ inserted: number; latestId: string | null } | null>;
  };
  /**
   * IRI-019: global HF token read for config-update frames. string = set,
   * null = clear, undefined = unknown (read failure — the key is omitted so
   * the agent keeps its current token). Optional: hub tests may omit it.
   */
  getHfToken?: () => Promise<string | null | undefined>;
  /** IRI-185 (ADR-0026): bearer token per probed port of a node, from the
   *  setup that owns the port. Optional: hub tests may omit it. */
  getEngineApiKeys?: (nodeId: string) => Promise<Map<number, string>>;
  /** IR-105: hub-pinned modelctl version; null = unset (agents keep env), absent = getter unavailable. */
  getModelctlPin?: () => Promise<string | null>;
  /**
   * IRI-165 (ADR-0021): fabric prober config for a node's config-update
   * (interval + expected peers). Absent or rejecting = the keys are omitted
   * and the agent keeps its defaults.
   */
  getNetConfig?: (nodeId: string) => Promise<{ netProbeIntervalS: number; netPeers: Array<{ iface: string; ip: string }> }>;
  /** IRI-164 (ADR-0021): a live fabric-rate frame; the lease manager decides whether it is forwarded. */
  onNetRates?: (nodeId: string, msg: NetRatesMsg) => void;
  /** IR-360: the inference-activity guard's tracker (fed from llm / llm-live frames). */
  activity?: ActivityTracker;
  /** IR-353: the snapshot carried the node's RJ45 Wake-on-LAN reading. */
  onWolReport?: (nodeId: string, iface: string, mac: string) => void;
  /**
   * IR-189: fired once per authenticated hello, after the socket is registered
   * and the config-update is sent. The clock-cap service re-applies any stored
   * cap the node lost while it was down (SPEC §10). Fire-and-forget: a slow
   * re-assert must never delay the hello path.
   */
  onNodeOnline?: (nodeId: string) => void;
  /** Injectables for tests. */
  writeFlushMs?: number;
  markSeenThrottleMs?: number;
  /**
   * IR-177: override the agent-frame cap (bytes). Unset, the hub reads
   * IRORI_MAX_FRAME_BYTES (default MAX_USAGE_FRAME_BYTES) so an operator can
   * widen the cap and let a poisoned backlog drain while the agent-side
   * size-bounding (IR-178) rolls out.
   */
  maxFrameBytes?: number;
}

/** Clock caps for one clocks-set frame (IRI-124); absent = leave that side alone. */
export interface ClockCaps {
  smMaxMHz?: number | null;
  cpuMaxMHz?: number | null;
}

export interface AgentHub {
  /** Registers the /agent-ws upgrade handler on the given HTTP server. */
  attach(server: Server): void;
  /** Ids of nodes with a live, authenticated agent connection. */
  online(): ReadonlySet<string>;
  /** ADR-0017: whether the node's agent reported scope isolation in its most
   *  recent hello (its setups survive agent restarts). False for old agents
   *  and before the first hello after a hub restart. */
  isScopeCapable(nodeId: string): boolean;
  /** IRI-184: the node's live agent passes script arguments to setup scripts. */
  supportsScriptArgs(nodeId: string): boolean;
  /** IRI-189/191: the node's live agent reports engine provenance and adopts. */
  supportsProvenance(nodeId: string): boolean;
  /** Sends a raw frame to a connected node's agent; false when offline. */
  sendToNode(nodeId: string, msg: unknown): boolean;
  /** Resends the node's config-update (probe ports, cadence, nasRoot, HF token) live. */
  refreshConfig(nodeId: string): Promise<boolean>;
  /** IRI-067: per-GPU clocks + cap state; null = agent offline or no reply (8 s). */
  clocks(nodeId: string): Promise<ClocksGetResultMsg | null>;
  /** IRI-067/IRI-124: apply (or null = reset) clock caps; an absent field
   *  leaves that side untouched. */
  setClocks(nodeId: string, caps: ClockCaps, persist?: boolean): Promise<ClocksSetResultMsg | null>;
  /** IRI-068: armed node shutdown; the agent acks, then powers off after graceS. */
  shutdownNode(nodeId: string, graceS: number, origin: string, wakeInS?: number): Promise<NodeShutdownAckMsg | null>;
  /** IR-360: the node's agent can arm an ACPI wake timer before a shutdown. */
  supportsTimedWake(nodeId: string): boolean;
  /** IR-355: armed node reboot; only for agents whose hello set `reboot`. */
  rebootNode(nodeId: string, graceS: number, origin: string): Promise<NodeRebootAckMsg | null>;
  /** IR-355: the node's live agent handles `node-reboot`. */
  supportsReboot(nodeId: string): boolean;
  /** IR-354: enable Wake-on-LAN on the node's RJ45 port; null = offline, no capability, or no reply. */
  setWol(nodeId: string): Promise<WolSetResultMsg | null>;
  /** IR-354: the node's live agent handles `wol-set`. */
  supportsWolSet(nodeId: string): boolean;
  stop(): void;
}

/**
 * IR-177: the agent-frame cap is env-tunable (IRORI_MAX_FRAME_BYTES, bytes).
 * Default stays MAX_USAGE_FRAME_BYTES — the agent-side size-bounding (IR-178)
 * is the real fix; the env override exists so a poisoned backlog can drain
 * through a temporarily wider cap without an agent restart.
 */
function resolveMaxFrameBytes(): number {
  const raw = Number.parseInt(process.env.IRORI_MAX_FRAME_BYTES?.trim() ?? "", 10);
  return Number.isFinite(raw) && raw > 0 ? raw : MAX_USAGE_FRAME_BYTES;
}

/**
 * Agent WebSocket hub. First frame must be a hello; the token is verified via
 * the store, unsupported agent versions are refused, and snapshots/llm probe
 * passes fan out to the rings + SSE while being persisted fire-and-forget.
 * DB failures buffer up to MAX_PENDING_WRITES (drop-oldest) and flush while
 * the DB is back. Every hello-ok is followed by a config-update carrying the
 * node's probe assignments and role-derived llm cadence.
 */
export function createAgentHub(deps: AgentHubDeps): AgentHub {
  const wss = new WebSocketServer({ noServer: true, maxPayload: deps.maxFrameBytes ?? resolveMaxFrameBytes() });
  const onlineNodes = new Set<string>();
  // ADR-0017: agents that reported scopeIsolation in their hello. In-memory
  // by design — a hub restart re-learns it from the reconnect hellos within
  // seconds, and an offline agent cannot be updated anyway.
  const scopeCapableNodes = new Set<string>();
  const scriptArgsNodes = new Set<string>();
  const provenanceNodes = new Set<string>();
  const rebootNodes = new Set<string>();
  const wolSetNodes = new Set<string>();
  const timedWakeNodes = new Set<string>();
  const nodeSockets = new Map<string, WebSocket>();
  const lastMarkedAt = new Map<string, number>();
  const pending: Array<{ nodeId: string; kind: "snapshot" | "llm" | "job-done" | "bench-done"; payload: unknown }> = [];
  const throttleMs = deps.markSeenThrottleMs ?? DEFAULT_MARK_SEEN_THROTTLE_MS;

  /**
   * IRI-185 (ADR-0026): the node's probe ports, each with the bearer token of
   * the setup that owns it. A failed token read sends the ports without
   * tokens rather than no config at all.
   */
  const llmAssignmentsWithKeys = async (
    id: string,
    row: Parameters<typeof nodeLlmAssignments>[0],
  ): Promise<Array<{ port: number; host: string; apiKey?: string }>> => {
    const assignments = nodeLlmAssignments(row);
    if (deps.getEngineApiKeys === undefined || assignments.length === 0) return assignments;
    const keys = await deps.getEngineApiKeys(id).catch((err: unknown) => {
      log.warn(`config-update for ${id}: bearer tokens unavailable (${err instanceof Error ? err.message : String(err)}) — probes go without`);
      return new Map<number, string>();
    });
    return assignments.map((a) => {
      // A token is for the node's own engine: an assignment that names any
      // other host never carries one.
      const apiKey = isLoopbackHost(a.host) ? keys.get(a.port) : undefined;
      return apiKey === undefined ? a : { ...a, apiKey };
    });
  };

  /** Builds and sends the node's config-update (probe ports, cadence, nasRoot, HF token). */
  const sendConfigUpdate = async (id: string, sendMsg: (msg: unknown) => void): Promise<void> => {
    const row = await deps.store.get(id);
    const msg: Record<string, unknown> = {
      type: "config-update",
      cadenceMs: deps.getCadenceMs(),
      llmPorts: await llmAssignmentsWithKeys(id, row),
      llmCadenceMs: row?.role === "worker" ? LLM_DETECT_CADENCE_MS : LLM_PROBE_CADENCE_MS,
      llmDetectOnly: row?.role === "worker",
      nasRoot: row?.nasRoot ?? null,
      // IR-101: cache owner for transfers; null = the agent's own user.
      cacheUser: row?.cacheUser ?? null,
    };
    // IRI-019: global HF token — set / clear / omit on read failure (the
    // agent keeps its current value when the key is absent).
    const hfToken = deps.getHfToken === undefined ? undefined : await deps.getHfToken().catch(() => undefined);
    if (hfToken !== undefined) msg.hfToken = hfToken;
    // IR-105: hub-pinned modelctl version — absent on a read failure (the
    // agent keeps its current value); null = unset, so the agent's env pin
    // applies again.
    const modelctlPin = deps.getModelctlPin === undefined ? undefined : await deps.getModelctlPin().catch(() => undefined);
    if (modelctlPin !== undefined) msg.modelctlPin = modelctlPin;
    // IRI-165: prober interval + expected peers; omitted on failure (agent keeps its values).
    if (row?.kind !== "nas") {
      const net = deps.getNetConfig === undefined ? undefined : await deps.getNetConfig(id).catch(() => undefined);
      if (net !== undefined) {
        msg.netProbeIntervalS = net.netProbeIntervalS;
        msg.netPeers = net.netPeers;
      }
    }
    sendMsg(msg);
  };

  let flushing = false;
  const flushTimer = setInterval(() => void flushPending(), deps.writeFlushMs ?? DEFAULT_WRITE_FLUSH_MS);
  flushTimer.unref();

  async function flushPending(): Promise<void> {
    if (flushing || pending.length === 0) return;
    flushing = true;
    try {
      while (pending.length > 0) {
        const next = pending[0]!;
        try {
          if (next.kind === "snapshot") await deps.store.insertSnapshot(next.nodeId, next.payload);
          else if (next.kind === "llm") await deps.llmStore.insertLlmSnapshot(next.nodeId, next.payload);
          else if (next.kind === "job-done") {
            const p = next.payload as { jobId: string; status: "succeeded" | "failed" | "canceled"; exitCode: number | null };
            await deps.jobEvents.onDone(next.nodeId, p.jobId, p.status, p.exitCode);
          } else {
            const p = next.payload as { runId: string; status: "completed" | "failed" | "canceled"; result: unknown; error: string | null };
            await deps.benchEvents.onDone(next.nodeId, p.runId, p.status, p.result, p.error);
          }
          pending.shift();
        } catch {
          break; // DB still unhealthy; retry on the next tick
        }
      }
    } finally {
      flushing = false;
    }
  }

  function enqueuePending(nodeId: string, kind: "snapshot" | "llm" | "job-done" | "bench-done", payload: unknown): void {
    pending.push({ nodeId, kind, payload });
    while (pending.length > MAX_PENDING_WRITES) pending.shift(); // drop oldest
  }

  // IRI-067/068: clocks + shutdown request/response — keyed `${nodeId}:${requestId}` (uuids
  // cannot collide, so a hub-wide map is safe across reconnects).
  const clocksPending = new Map<string, { resolve: (frame: ClocksGetResultMsg | ClocksSetResultMsg | NodeShutdownAckMsg | NodeRebootAckMsg | WolSetResultMsg) => void; timer: NodeJS.Timeout }>();

  wss.on("connection", (ws: WebSocket, req: IncomingMessage) => {
    let nodeId: string | null = null;
    let agentVersion: string | null = null;
    let chain: Promise<void> = Promise.resolve();

    const sendMsg = (msg: unknown): void => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
    };
    const reject = (message: string): void => {
      log.warn(`rejected agent from ${req.socket.remoteAddress ?? "unknown"}: ${message}`);
      sendMsg({ type: "error", message });
      ws.close();
    };
    const markSeen = async (id: string, version: string): Promise<void> => {
      const now = Date.now();
      if (now - (lastMarkedAt.get(id) ?? 0) < throttleMs) return;
      lastMarkedAt.set(id, now);
      try {
        await deps.store.markSeen(id, version);
      } catch {
        lastMarkedAt.delete(id); // allow a retry on the next event
      }
    };

    // Serialize frames per connection so hello auth always precedes snapshots.
    ws.on("message", (raw: RawData) => {
      chain = chain.then(() => handleMessage(raw)).catch(() => {});
    });

    async function handleMessage(raw: RawData): Promise<void> {
      let data: unknown;
      try {
        const text = Buffer.isBuffer(raw)
          ? raw.toString()
          : Array.isArray(raw)
            ? Buffer.concat(raw).toString()
            : Buffer.from(new Uint8Array(raw)).toString();
        data = JSON.parse(text);
      } catch {
        // Unauthenticated garbage closes; later garbage is tolerated with an error frame.
        if (nodeId === null) return reject("invalid message frame");
        sendMsg({ type: "error", message: "invalid message frame" });
        return;
      }
      const parsed = agentMsgSchema.safeParse(data);
      if (!parsed.success) {
        // Job/catalog frames are AgentServerMsg, not AgentMsg — the second
        // handler owns them; never send an error frame for those.
        if (agentServerMsgSchema.safeParse(data).success) return;
        if (nodeId === null) return reject("invalid message frame");
        sendMsg({ type: "error", message: "invalid message frame" });
        return;
      }
      const msg = parsed.data;

      const currentId = nodeId;
      if (currentId === null) {
        if (msg.type !== "hello") return reject("first frame must be hello");
        const id = await deps.store.verifyToken(msg.token);
        if (id === null) return reject("invalid agent token");
        if (!isAgentSupported(msg.agentVersion)) {
          return reject(`unsupported agent version: ${msg.agentVersion}`);
        }
        nodeId = id;
        agentVersion = msg.agentVersion;
        onlineNodes.add(id);
        nodeSockets.set(id, ws);
        // ADR-0017: the hello is the capability source of truth — a downgraded
        // or replaced agent re-decides it on the next hello.
        if (msg.scopeIsolation === true) scopeCapableNodes.add(id);
        else scopeCapableNodes.delete(id);
        if (msg.scriptArgs === true) scriptArgsNodes.add(id);
        else scriptArgsNodes.delete(id);
        if (msg.provenance === true) provenanceNodes.add(id);
        else provenanceNodes.delete(id);
        if (msg.reboot === true) rebootNodes.add(id);
        else rebootNodes.delete(id);
        if (msg.wolSet === true) wolSetNodes.add(id);
        else wolSetNodes.delete(id);
        if (msg.timedWake === true) timedWakeNodes.add(id);
        else timedWakeNodes.delete(id);
        // IRI-012: settle any in-flight agent-update from the fresh version.
        // markSeen is throttled, so this hook is the only unthrottled spot.
        if (deps.jobEvents?.onHello) void deps.jobEvents.onHello(id, msg.agentVersion).catch(() => {});
        // IR-131: rows the fresh agent no longer runs are dead processes.
        if (deps.jobEvents?.onOrphans) void deps.jobEvents.onOrphans(id, msg.activeJobs).catch(() => {});
        deps.sse.send({ type: "node-online", serverTimeMs: Date.now(), nodeId: id, agentVersion });
        // Hello is once per connection: record the version immediately (the
        // update gate and drift views read it). Snapshots stay throttled.
        lastMarkedAt.set(id, Date.now());
        // IR-260: the hello carries the running bundle's hash (absent on old
        // agents) — explicit null clears a hash a downgraded agent can no
        // longer report. The throttled snapshot flushes pass undefined and
        // never touch it.
        deps.store.markSeen(id, msg.agentVersion, msg.bundleSha256 ?? null).catch(() => lastMarkedAt.delete(id));
        sendMsg({ type: "hello-ok", nodeId: id, cadenceMs: deps.getCadenceMs(), serverVersion: deps.serverVersion });
        // Probe assignments + role-derived cadence. A worker's role may change
        // without a reconnect only via a later config-update; hello covers boot.
        await sendConfigUpdate(id, sendMsg);
        // IR-189: SPEC §10 — re-apply stored clock caps the node lost while it
        // was down. Fire-and-forget so a slow nvidia-smi never delays hello.
        deps.onNodeOnline?.(id);
        return;
      }

      if (msg.type === "snapshot") {
        const snapshot: HardwareSnapshot = msg.snapshot;
        const prev = deps.rings.latest(currentId);
        deps.rings.push(currentId, snapshot);
        deps.sse.send({ type: "snapshot", serverTimeMs: Date.now(), nodeId: currentId, snapshot });
        if (snapshot.wol !== null && snapshot.wol !== undefined) deps.onWolReport?.(currentId, snapshot.wol.iface, snapshot.wol.mac);
        // IRI-013: GPU throttle-reason set changes become feed events
        // (e.g. "HW Slowdown" appearing, then clearing) without any new
        // agent surface — computed from consecutive snapshots.
        for (const t of thermalTransitions(prev?.gpus ?? [], snapshot.gpus)) {
          deps.sse.send({ type: "thermal", serverTimeMs: Date.now(), nodeId: currentId, gpuIndex: t.gpuIndex, active: t.active });
        }
        void markSeen(currentId, agentVersion ?? "unknown");
        try {
          await deps.store.insertSnapshot(currentId, snapshot);
        } catch {
          enqueuePending(currentId, "snapshot", snapshot);
        }
        return;
      }

      if (msg.type === "llm") {
        const entry: LlmRingEntry = { serverTimeMs: Date.now(), ports: msg.ports };
        deps.rings.pushLlm(currentId, entry);
        deps.activity?.noteProbe(currentId, msg.ports);
        deps.sse.send({ type: "llm", serverTimeMs: entry.serverTimeMs, nodeId: currentId, ports: msg.ports });
        const payload = { schemaVersion: msg.schemaVersion, agentVersion: msg.agentVersion, ports: msg.ports };
        try {
          await deps.llmStore.insertLlmSnapshot(currentId, payload);
        } catch {
          enqueuePending(currentId, "llm", payload);
        }
        return;
      }

      if (msg.type === "llm-live") {
        // IR-326: ephemeral — SSE only, never a ring, the journal or storage
        // (FEED_EXCLUDED); the capture proxy's own ring is the history.
        deps.sse.send({ type: "llm-live", serverTimeMs: Date.now(), nodeId: currentId, ports: msg.ports });
        deps.activity?.noteLive(currentId, msg.ports);
        return;
      }

      if (msg.type === "net-rates") {
        // IRI-164: SSE only (via the lease manager) — never rings or the DB.
        deps.onNetRates?.(currentId, msg);
        return;
      }

      if (msg.type === "ping") sendMsg({ type: "pong", t: msg.t });
      // A repeated hello on an authenticated connection is ignored.
    }

    // Agent→server frames (jobs + catalog) ride the same socket; route them
    // through the deps so persistence stays outside the hub. Setup frames are
    // processed through a per-socket chain so ordering (stopping → stopped →
    // ack) is preserved despite the async DB work.
    let setupChain = Promise.resolve();
    let usageChain = Promise.resolve();
    // IRI-078: log batches serialize per connection so acks reach the agent
    // in send order (same contract as usage).
    let logChain = Promise.resolve();
    // IR-106: job output and terminal frames ride their own chain — the
    // settle reads the output row it just wrote (models-inventory report),
    // so back-to-back frames must not race the insert.
    let jobChain = Promise.resolve();
    ws.on("message", (raw: RawData) => {
      if (nodeId === null) return;
      const text = Buffer.isBuffer(raw)
        ? raw.toString()
        : Array.isArray(raw)
          ? Buffer.concat(raw).toString()
          : Buffer.from(new Uint8Array(raw)).toString();
      let data: unknown;
      try {
        data = JSON.parse(text);
      } catch {
        return;
      }
      const parsed = agentServerMsgSchema.safeParse(data);
      if (!parsed.success) {
        // snapshot/llm/ping/hello belong to the first handler — not an error here.
        if (agentMsgSchema.safeParse(data).success) return;
        log.error(`agentServerFrame parse failed: ${text.slice(0, 120)}`);
        return;
      }
      // Trace only: this fires for every routine frame (usage-batch, log-batch,
      // setup-event). At error level it buried real failures in the live log.
      log.debug(`agentServerFrame ${parsed.data.type} from ${nodeId}`);
      const currentId: string = nodeId;
      const frame = parsed.data;
      if (frame.type === "clocks-get-result" || frame.type === "clocks-set-result" || frame.type === "node-shutdown-ack" || frame.type === "node-reboot-ack" || frame.type === "wol-set-result") {
        // IRI-067: resolve the matching pending request; a reply after the
        // caller timed out is dropped (the map entry is already gone).
        const key = `${currentId}:${frame.id}`;
        const pending = clocksPending.get(key);
        if (pending !== undefined) {
          clocksPending.delete(key);
          clearTimeout(pending.timer);
          pending.resolve(frame);
        }
      } else if (frame.type === "job-output" || frame.type === "job-done" || frame.type === "job-cancel-ack") {
        jobChain = jobChain.then(async () => {
          try {
            if (frame.type === "job-output") await deps.jobEvents.onOutput(currentId, frame.jobId, frame.seq, frame.line);
            else if (frame.type === "job-cancel-ack") await deps.jobEvents.onCancelAck(currentId, frame.jobId);
            else await deps.jobEvents.onDone(currentId, frame.jobId, frame.status, frame.exitCode);
          } catch {
            // Terminal: a transient DB failure must not strand the one-active slot.
            if (frame.type === "job-done") {
              enqueuePending(currentId, "job-done", { jobId: frame.jobId, status: frame.status, exitCode: frame.exitCode });
            }
          }
        });
      } else if (frame.type === "catalog") {
        void deps.jobEvents.onCatalog(currentId, frame.source, frame.entries).catch(() => {});
      } else if (frame.type === "bench-progress") {
        deps.benchEvents.onProgress(currentId, frame.runId, frame.progress);
      } else if (frame.type === "bench-done") {
        void deps.benchEvents
          .onDone(currentId, frame.runId, frame.status, frame.result ?? null, frame.error)
          .catch(() =>
            enqueuePending(currentId, "bench-done", { runId: frame.runId, status: frame.status, result: frame.result ?? null, error: frame.error }),
          );
      } else if (frame.type === "setup-ack" || frame.type === "setup-event" || frame.type === "setup-log" || frame.type === "setup-validate-result") {
        setupChain = setupChain.then(() => routeSetupFrame(frame, currentId)).catch(() => {});
      } else if (frame.type === "usage-batch") {
        // Serialized per connection so acks reach the agent in send order.
        const events = frame.events;
        usageChain = usageChain
          .then(async () => {
            const ok = await deps.usageEvents.onBatch(currentId, events);
            if (!ok) return;
            // Live view + feed: one frame per captured request, post-insert.
            // IR-52: body bytes stay server-side — the browser gets metadata.
            const serverTimeMs = Date.now();
            for (const request of events) {
              const live = request.parts.length
                ? { ...request, parts: request.parts.map(({ gz: _gz, ...meta }) => meta) }
                : request;
              deps.sse.send({ type: "usage", serverTimeMs, nodeId: currentId, request: live });
            }
            sendMsg({ type: "usage-batch-ack", ids: events.map((e) => e.id) });
          })
          .catch(() => {});
      } else if (frame.type === "log-batch") {
        // IRI-078: durable log ingest. Serialized like usage so acks arrive in
        // send order. A null result (DB down) sends NO ack — the agent's
        // buffer keeps the rows and redelivers (the store dedupes on eventId).
        const events = frame.events;
        const dropped = frame.dropped;
        logChain = logChain
          .then(async () => {
            if (deps.logEvents === undefined) {
              // No store wired (degraded hub): ack nothing, drop the frame —
              // the agent's bounded buffer keeps trying until the DB is back.
              return;
            }
            const result = await deps.logEvents.onBatch(currentId, events, dropped);
            if (result === null) return;
            sendMsg({ type: "log-batch-ack", ids: events.map((e) => e.eventId) });
            // Wake-up for the Logs view (the rows themselves are REST). Only
            // when something actually stored — a pure-redelivery batch that
            // inserted nothing needs no pulse.
            if (result.inserted > 0) {
              deps.sse.send({
                type: "log-update",
                serverTimeMs: Date.now(),
                nodeId: currentId,
                count: result.inserted,
                latestId: result.latestId,
              });
            }
          })
          .catch(() => {});
      }
    });

    const routeSetupFrame = (frame: Extract<AgentServerMsg, { type: `setup-${string}` }>, senderNodeId: string): Promise<void> => {
      if (frame.type === "setup-ack") {
        deps.setupEvents.onAck(frame, senderNodeId);
        return Promise.resolve();
      }
      if (frame.type === "setup-event") return deps.setupEvents.onEvent(frame, senderNodeId);
      if (frame.type === "setup-log") return deps.setupEvents.onLog(frame, senderNodeId);
      deps.setupEvents.onValidateResult(frame, senderNodeId);
      return Promise.resolve();
    };

    // IR-177: a protocol violation (e.g. a frame over maxPayload) makes the
    // ws receiver emit 'error' on this socket. Without a listener, node turns
    // it into an unhandled 'error' event and the whole hub process dies — the
    // 2026-11-04 incident (482 restarts). Log once, close gracefully; the
    // close path reaps the registration and the agent reconnects.
    let socketErrored = false;
    ws.on("error", (err: Error) => {
      if (socketErrored) return;
      socketErrored = true;
      log.error(`agent socket error from ${nodeId ?? "unauthenticated"} (${err.message}) — closing socket`);
      try {
        ws.close(1009, "frame too large");
      } catch {
        // The socket is already dead; the close handler reaps it.
      }
    });

    ws.on("close", () => {
      if (nodeId === null) return;
      // A reconnecting agent's new hello already owns the registration; a
      // half-open old socket firing close late must not deregister it.
      if (nodeSockets.get(nodeId) !== ws) return;
      onlineNodes.delete(nodeId);
      nodeSockets.delete(nodeId);
      lastMarkedAt.delete(nodeId);
      deps.sse.send({ type: "node-offline", serverTimeMs: Date.now(), nodeId, agentVersion });
    });
  });

  return {
    attach(server) {
      server.on("upgrade", (req, socket, head) => {
        const { pathname } = new URL(req.url ?? "/", "http://localhost");
        if (pathname !== "/agent-ws") {
          socket.destroy();
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
      });
    },
    online: () => onlineNodes,
    isScopeCapable: (nodeId) => scopeCapableNodes.has(nodeId),
    supportsScriptArgs: (nodeId) => scriptArgsNodes.has(nodeId),
    supportsProvenance: (nodeId) => provenanceNodes.has(nodeId),
    supportsReboot: (nodeId) => rebootNodes.has(nodeId),
    supportsWolSet: (nodeId) => wolSetNodes.has(nodeId),
    supportsTimedWake: (nodeId) => timedWakeNodes.has(nodeId),
    sendToNode(nodeId, msg) {
      const ws = nodeSockets.get(nodeId);
      if (ws === undefined || ws.readyState !== WebSocket.OPEN) return false;
      ws.send(JSON.stringify(msg));
      return true;
    },
    async refreshConfig(nodeId) {
      const ws = nodeSockets.get(nodeId);
      if (ws === undefined || ws.readyState !== WebSocket.OPEN) return false;
      await sendConfigUpdate(nodeId, (msg) => ws.send(JSON.stringify(msg)));
      return true;
    },
    async clocks(nodeId) {
      // IRI-067: request/response over the agent socket; null = offline or
      // no reply within 8 s (nvidia-smi timeouts are bounded at 3 s).
      const id = randomUUID();
      const ws = nodeSockets.get(nodeId);
      if (ws === undefined || ws.readyState !== WebSocket.OPEN) return null;
      const reply = await new Promise<ClocksGetResultMsg | null>((resolve) => {
        const timer = setTimeout(() => {
          clocksPending.delete(`${nodeId}:${id}`);
          resolve(null);
        }, 8000);
        clocksPending.set(`${nodeId}:${id}`, { resolve: (f) => resolve(f as ClocksGetResultMsg), timer });
        ws.send(JSON.stringify({ type: "clocks-get", id }));
      });
      return reply;
    },
    async setClocks(nodeId, caps, persist = false) {
      const id = randomUUID();
      const ws = nodeSockets.get(nodeId);
      if (ws === undefined || ws.readyState !== WebSocket.OPEN) return null;
      const reply = await new Promise<ClocksSetResultMsg | null>((resolve) => {
        const timer = setTimeout(() => {
          clocksPending.delete(`${nodeId}:${id}`);
          resolve(null);
        }, 8000);
        clocksPending.set(`${nodeId}:${id}`, { resolve: (f) => resolve(f as ClocksSetResultMsg), timer });
        ws.send(
          JSON.stringify({
            type: "clocks-set",
            id,
            ...(caps.smMaxMHz !== undefined ? { smMaxMHz: caps.smMaxMHz } : {}),
            ...(caps.cpuMaxMHz !== undefined ? { cpuMaxMHz: caps.cpuMaxMHz } : {}),
            ...(persist ? { persist: true } : {}),
          }),
        );
      });
      return reply;
    },
    async shutdownNode(nodeId, graceS, origin, wakeInS) {
      if (wakeInS !== undefined && !timedWakeNodes.has(nodeId)) {
        return { type: "node-shutdown-ack", id: randomUUID(), ok: false, error: "the node's agent cannot arm a wake timer — not shut down" };
      }
      // IRI-068: fire-and-ack — the agent acks BEFORE the grace poweroff.
      const id = randomUUID();
      const ws = nodeSockets.get(nodeId);
      if (ws === undefined || ws.readyState !== WebSocket.OPEN) return null;
      const reply = await new Promise<NodeShutdownAckMsg | null>((resolve) => {
        const timer = setTimeout(() => {
          clocksPending.delete(`${nodeId}:${id}`);
          resolve(null);
        }, 8000);
        clocksPending.set(`${nodeId}:${id}`, { resolve: (f) => resolve(f as NodeShutdownAckMsg), timer });
        // IR-360: wakeInS only to agents that announced the timer (an older
        // agent would drop it and power off with no wake). A caller that asks
        // for a wake the agent cannot arm is refused, never silently downgraded.
        const wake = wakeInS !== undefined ? { wakeInS } : {};
        ws.send(JSON.stringify({ type: "node-shutdown", id, graceS, origin, ...wake }));
      });
      return reply;
    },
    async rebootNode(nodeId, graceS, origin) {
      // IR-355: same fire-and-ack as the shutdown. Never sent to an agent
      // without the capability: it would drop the frame (no harm), but the
      // caller must say "too old" instead of waiting for a timeout.
      if (!rebootNodes.has(nodeId)) return null;
      const id = randomUUID();
      const ws = nodeSockets.get(nodeId);
      if (ws === undefined || ws.readyState !== WebSocket.OPEN) return null;
      return new Promise<NodeRebootAckMsg | null>((resolve) => {
        const timer = setTimeout(() => {
          clocksPending.delete(`${nodeId}:${id}`);
          resolve(null);
        }, 8000);
        clocksPending.set(`${nodeId}:${id}`, { resolve: (f) => resolve(f as NodeRebootAckMsg), timer });
        ws.send(JSON.stringify({ type: "node-reboot", id, graceS, origin }));
      });
    },
    async setWol(nodeId) {
      if (!wolSetNodes.has(nodeId)) return null;
      const id = randomUUID();
      const ws = nodeSockets.get(nodeId);
      if (ws === undefined || ws.readyState !== WebSocket.OPEN) return null;
      return new Promise<WolSetResultMsg | null>((resolve) => {
        // ethtool + nmcli + a read-back: allow more than the clocks timeout.
        const timer = setTimeout(() => {
          clocksPending.delete(`${nodeId}:${id}`);
          resolve(null);
        }, 20_000);
        clocksPending.set(`${nodeId}:${id}`, { resolve: (f) => resolve(f as WolSetResultMsg), timer });
        ws.send(JSON.stringify({ type: "wol-set", id }));
      });
    },
    stop() {
      clearInterval(flushTimer);
      for (const ws of wss.clients) ws.close(1001, "server shutting down");
    },
  };
}
