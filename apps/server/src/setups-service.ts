import { randomUUID } from "node:crypto";
import type { Response } from "express";
import { and, desc, eq, inArray, ne } from "drizzle-orm";
import {
  deriveNodeRoles,
  diffNodeRoles,
  customEnvSchema,
  envExportsSchema,
  modelIdMatches,
  parseTransferProgress,
  pickPortEngineOwner,
  pickStoreNode,
  PUSH_STREAMS_DEFAULT,
  rankPushSources,
  setupInfoSchema,
  setupNodeSchema,
  scriptArgsSchema,
  transferStageSchema,
  type SetupAckMsg,
  type SetupCreateInput,
  type SetupEventMsg,
  type SetupInfo,
  type SetupLogMsg,
  type SetupPatchInput,
  type SetupStatus,
  type SetupTransfer,
  type SetupValidateResultMsg,
  type SseEvent,
  type TransferStage,
  storeLinkVisible,
  syncNeedsVisibleLink,
  STORE_LINK_HIDDEN_REASON,
  type InventoryStore,
  type Topology,
} from "@irori/core";
import { decryptSecret, encryptSecret, nodes, setupRuns, setups, setupTransfers, type Db, type NodeRecord } from "@irori/db";
import type { Rings } from "./rings.js";
import type { SseHub } from "./sse.js";
import type { JobsService } from "./jobs-service.js";
import { readBodyRetention } from "./usage-retention.js";

/**
 * Serving setups (M5, SPEC §7): CRUD + start/stop orchestration through the
 * head agent's supervision driver, health derived from the node's LLM probe,
 * and staged model transfers that chain M4 jobs with parsed rsync progress.
 */

export class SetupNotFoundError extends Error {}
export class SetupBusyError extends Error {}
export class SetupOfflineError extends Error {}
export class SetupStartError extends Error {}
export class SetupInvalidError extends Error {}

export type TransferStageStatus = TransferStage["status"];

export type TransferInfo = SetupTransfer;

export interface SetupsService {
  list(): Promise<SetupInfo[]>;
  get(id: string): Promise<SetupInfo | null>;
  create(input: SetupCreateInput): Promise<SetupInfo>;
  patch(id: string, patch: SetupPatchInput): Promise<SetupInfo>;
  remove(id: string): Promise<void>;
  start(id: string): Promise<SetupInfo>;
  /** IRI-191: take over the engine started outside Irori on the setup's port. */
  adopt(id: string): Promise<SetupInfo>;
  stop(id: string): Promise<SetupInfo>;
  onDriverAck(msg: SetupAckMsg, senderNodeId: string): Promise<void>;
  /** Create-time `test -x` validation on the head agent (10 s timeout). */
  validateScripts(nodeId: string, scripts: string[]): Promise<Array<{ script: string; ok: boolean; error: string | null }>>;
  onValidateResult(msg: SetupValidateResultMsg, senderNodeId: string): void;
  onDriverEvent(msg: SetupEventMsg, senderNodeId: string): Promise<void>;
  onDriverLog(msg: SetupLogMsg, senderNodeId: string): Promise<void>;
  /** Per-setup log SSE: replays the ring, then streams live lines. */
  attachLog(res: Response, setupId: string): void;
  /** Periodic driver-truth poll + health evaluation; call on an interval. */
  tick(): Promise<void>;
  transfers(setupId: string): Promise<TransferInfo[]>;
  createTransfer(setupId: string, targetNodeIds: string[]): Promise<TransferInfo>;
  cancelTransfer(transferId: string): Promise<boolean>;
  onJobOutput(nodeId: string, jobId: string, seq: number, line: string): Promise<void>;
  onJobDone(nodeId: string, jobId: string, status: string, exitCode: number | null): Promise<void>;
  /**
   * IRI-178: the hub finished repairing a failed push (ADR-0014). A transfer
   * stage waiting on that job moves to the re-push, or fails with the reason
   * when the repair gave up.
   */
  onPushRemediated(jobId: string, outcome: { retryJobId: string } | { reason: string }): Promise<void>;
  /** Re-attaches transfers that were running when the server restarted. */
  recover(): Promise<void>;
  /**
   * IRI-185 (ADR-0026): the bearer token per probed port of a head node, for
   * its config-update. A token is presented only while its setup is starting
   * or running; stopping and stopped setups present none. "Running" includes
   * a setup the hub adopted because something answers its port (the IR-151
   * poll-truth rule), so the token goes to whatever answers that port on the
   * head — the setup's engine, started by Irori or by hand. A token that
   * cannot be decrypted is skipped, never guessed.
   */
  engineApiKeys(nodeId: string): Promise<Map<number, string>>;
}

export interface SetupsServiceDeps {
  db: Db;
  rings: Rings;
  sse: Pick<SseHub, "send">;
  getNode: (id: string) => Promise<NodeRecord | null>;
  getNodes: () => Promise<NodeRecord[]>;
  online: () => ReadonlySet<string>;
  sendToNode: (nodeId: string, msg: unknown) => boolean;
  refreshNodeConfig: (nodeId: string) => Promise<boolean>;
  /** IRI-185: ENCRYPTION_KEY hex (ADR-0002) for setup bearer tokens. Without
   *  it a token cannot be saved and none is handed to agents. */
  encryptionKey?: string | null;
  /** IRI-184: the node's live agent passes script arguments (hello `scriptArgs`). */
  supportsScriptArgs?: (nodeId: string) => boolean;
  /** IRI-189/191: the head's agent reports provenance and handles setup-adopt. */
  supportsProvenance?: (nodeId: string) => boolean;
  jobs: Pick<JobsService, "create" | "cancel" | "findModel" | "presentNodesFor">;
  /** IRI-173: the node's latest inventory store view (null = no report). */
  getStoreView?: (nodeId: string) => Promise<InventoryStore | null>;
  /** IRI-175: the node's reported modelctl version for the user a sync
   *  runs as (null = unknown). */
  getSyncModelctlVersion?: (nodeId: string, cacheUser: string | null) => Promise<string | null>;
  /** IRI-178: true while the hub is repairing this failed push and will re-run it. */
  isPushBeingRepaired?: (jobId: string) => boolean;
  /** IRI-177 (ADR-0024): the fabric topology; absent or failing = no push route. */
  getTopology?: () => Promise<Pick<Topology, "links" | "switches" | "nodes">>;
  log?: (message: string) => void;
}

const ACK_TIMEOUT_MS = 15_000;
/** Stop ack: the agent waits gracefulMs + 30 s for the stop script, then the
 *  recorded-group fallback — the ack must outlive both. */
const STOP_ACK_TIMEOUT_MS = 75_000;
const LOG_RING_LINES = 1000;
const PROGRESS_EMIT_MS = 1_000;
const DRIVER_POLL_EVERY = 3; // ticks

/** Rows that may still own an engine on their head port (IR-155). */
const LIVE_STATUS: Record<string, true> = { starting: true, running: true, stopping: true };
const isLiveStatus = (status: string): boolean => LIVE_STATUS[status] === true;
/** IRI-185 (ADR-0026): the statuses in which a setup's bearer token is handed
 *  to its head's probe. Not `stopping`: a stop is already under way. */
const presentsToken = (status: string): boolean => status === "starting" || status === "running";

function iso(d: Date | null): string | null {
  return d === null ? null : d.toISOString();
}

function shortName(model: string): string {
  const last = model.split("/").pop() ?? model;
  return last.length > 0 ? last : model;
}

function toNodes(raw: unknown): Array<{ nodeId: string; role: "worker" }> {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item) => {
    const parsed = setupNodeSchema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });
}

/** IRI-184: a stored argument list; anything the contract would refuse reads
 *  as no arguments rather than failing every read of the row. */
function toArgs(raw: unknown): string[] {
  const parsed = scriptArgsSchema.safeParse(raw);
  return parsed.success ? parsed.data : [];
}

/**
 * The env a setup's scripts run with — one builder for start and adopt, so a
 * run's stop script never sees a different set. IR-370: the operator's
 * variables go in first and Irori's own after, so Irori's always win. Stored
 * variables are checked again here: they are only ever saved valid, but a row
 * written by another hub version must not reach the root launcher unchecked.
 */
function scriptEnv(row: typeof setups.$inferSelect): Record<string, string> {
  const cfg = envExportsSchema.parse(row.env);
  const custom = customEnvSchema.safeParse(cfg.custom);
  if (!custom.success) {
    throw new SetupStartError(
      `the stored environment variables are not valid (${custom.error.issues[0]!.message}) — edit the setup and save it again`,
    );
  }
  const env: Record<string, string> = { ...custom.data };
  if (cfg.modelName) env.MODEL_NAME = row.model;
  // ADR-0008 §7: captured setups get the agent-chosen loopback engine
  // port injected agent-side ($PORT contract) — the server cannot know a
  // node-local free port, so it omits PORT here.
  if (cfg.port && row.captureProxy !== true) env.PORT = String(row.port);
  if (cfg.extraArgs.length > 0) env.EXTRA_ARGS = cfg.extraArgs;
  return env;
}

function toStages(raw: unknown): TransferStage[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item) => {
    const parsed = transferStageSchema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });
}

export function createSetupsService(deps: SetupsServiceDeps): SetupsService {
  const toInfo = (row: typeof setups.$inferSelect, lastRunId: string | null = null): SetupInfo =>
    setupInfoSchema.parse({
      id: row.id,
      name: row.name,
      kind: row.kind === "cluster" ? "cluster" : "single",
      model: row.model,
      port: row.port,
      headNodeId: row.headNodeId,
      nodes: toNodes(row.nodes),
      scriptStart: row.scriptStart,
      scriptStop: row.scriptStop,
      scriptStartArgs: toArgs(row.scriptStartArgs),
      scriptStopArgs: toArgs(row.scriptStopArgs),
      env: envExportsSchema.parse(row.env),
      apiKeySet: row.apiKeyEnc !== null,
      captureProxy: row.captureProxy === true,
      bodyRetention: row.bodyRetention === true,
      status: row.status,
      health: row.health,
      lastError: row.lastError,
      startupTimeoutMs: row.startupTimeoutMs,
      lastStartedAt: iso(row.lastStartedAt),
      lastRunId,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    });

  /** IRI-078: newest run row for one setup (the Logs deep-link run key). */
  const latestRunId = async (setupId: string): Promise<string | null> => {
    const [run] = await deps.db
      .select({ id: setupRuns.id })
      .from(setupRuns)
      .where(eq(setupRuns.setupId, setupId))
      .orderBy(desc(setupRuns.startedAt))
      .limit(1);
    return run?.id ?? null;
  };

  const toInfoWithRun = async (row: typeof setups.$inferSelect): Promise<SetupInfo> => toInfo(row, await latestRunId(row.id));

  /** Batched latest-run map for list() — one query, never N+1. */
  const latestRunIds = async (setupIds: string[]): Promise<Map<string, string>> => {
    const map = new Map<string, string>();
    if (setupIds.length === 0) return map;
    const rows = await deps.db
      .select({ id: setupRuns.id, setupId: setupRuns.setupId })
      .from(setupRuns)
      .where(inArray(setupRuns.setupId, setupIds))
      .orderBy(desc(setupRuns.startedAt));
    for (const row of rows) {
      // Rows are globally DESC by startedAt: the FIRST hit per setup is its newest run.
      if (!map.has(row.setupId)) map.set(row.setupId, row.id);
    }
    return map;
  };

  // Pending start/stop acks from the head agent.
  const pending = new Map<string, { resolve: (r: { ok: boolean; error: string | null }) => void; timer: NodeJS.Timeout }>();
  const settleAck = (setupId: string, ok: boolean, error: string | null): boolean => {
    const entry = pending.get(setupId);
    if (!entry) return false;
    clearTimeout(entry.timer);
    pending.delete(setupId);
    entry.resolve({ ok, error });
    return true;
  };

  /**
   * Review N4/D3: claim the one agent-request slot of a setup SYNCHRONOUSLY,
   * before any await — two concurrent requests cannot both pass a check and
   * overwrite each other's slot (acks carry no kind). null = taken. The ack
   * timeout is armed by `sent()` once the frame actually goes out, so slow
   * pre-send work never times a request out after the agent got it.
   * `release` frees the slot if still ours.
   */
  const claimAck = (
    setupId: string,
    timeoutMs: number,
    timeoutError: string,
  ): { promise: Promise<{ ok: boolean; error: string | null }>; sent: () => void; release: () => void } | null => {
    if (pending.has(setupId)) return null;
    const { promise, resolve } = Promise.withResolvers<{ ok: boolean; error: string | null }>();
    // Unarmed until sent(): a placeholder handle the slot can be matched by.
    const slot: { resolve: typeof resolve; timer: ReturnType<typeof setTimeout> } = { resolve, timer: setTimeout(() => {}, 0) };
    clearTimeout(slot.timer);
    pending.set(setupId, slot);
    return {
      promise,
      sent: () => {
        if (pending.get(setupId) !== slot) return; // already acked
        slot.timer = setTimeout(() => {
          if (pending.get(setupId) === slot) pending.delete(setupId);
          resolve({ ok: false, error: timeoutError });
        }, timeoutMs);
      },
      release: () => {
        clearTimeout(slot.timer);
        if (pending.get(setupId) === slot) pending.delete(setupId);
      },
    };
  };
  const BUSY_MESSAGE = "another start, stop or adoption of this setup is waiting for the agent";

  // Pending create-time script validations. The expected sender is recorded
  // so a rogue agent cannot resolve another node's validation.
  const pendingValidate = new Map<
    string,
    { resolve: (r: Array<{ script: string; ok: boolean; error: string | null }>) => void; timer: NodeJS.Timeout; nodeId: string }
  >();

  // Driver-status mirror for the feed throttle (IR-148): weight loading is
  // the densest engine-output phase, so while the hub row says "starting" the
  // shared feed runs at ~10 fps instead of the IR-124 1 fps cap. Mirrored at
  // every row write (updateRow is the single write path) and hydrated from
  // the DB on miss so a hub restart mid-start keeps the fast rate (the agent
  // re-sends identical poll states, which dedup keeps from re-announcing).
  const statusBySetup = new Map<string, SetupStatus>();
  const statusOf = async (setupId: string): Promise<SetupStatus | null> => {
    const cached = statusBySetup.get(setupId);
    if (cached !== undefined) return cached;
    const [row] = await deps.db.select({ status: setups.status }).from(setups).where(eq(setups.id, setupId)).limit(1);
    if (!row) return null;
    // Don't clobber a newer value a concurrent updateRow already mirrored.
    if (!statusBySetup.has(setupId)) statusBySetup.set(setupId, row.status as SetupStatus);
    return row.status as SetupStatus;
  };

  /** IRI-185: re-send the head's config when a setup on that port holds a
   *  bearer token — the set of tokens the probe should present may have
   *  changed. A failed push is not an error here: the next hello carries it. */
  const refreshIfTokenOnPort = async (headNodeId: string, port: number): Promise<void> => {
    const onPort = await deps.db
      .select({ apiKeyEnc: setups.apiKeyEnc })
      .from(setups)
      .where(and(eq(setups.headNodeId, headNodeId), eq(setups.port, port)));
    if (onPort.some((s) => s.apiKeyEnc !== null)) await deps.refreshNodeConfig(headNodeId).catch(() => false);
  };

  const updateRow = async (id: string, patch: Partial<typeof setups.$inferInsert>): Promise<void> => {
    // IRI-185 (ADR-0026): a token is presented only while its setup is
    // starting or running. The previous status comes from the in-memory mirror
    // and is read and replaced in one synchronous step, so two writers cannot
    // both act on the same "before" (a DB pre-read could). Unknown (first write
    // since boot) counts as a change.
    const previous = patch.status === undefined ? undefined : statusBySetup.get(id);
    if (patch.status !== undefined) {
      statusBySetup.set(id, patch.status);
      // IR-151: a settled stop arms the probe-truth grace (a pre-kill snapshot
      // must not promote the row back); a fresh start disarms it.
      if (patch.status === "stopped") stopSettledMs.set(id, Date.now());
      else if (patch.status === "starting") stopSettledMs.delete(id);
    }
    await deps.db.update(setups).set({ ...patch, updatedAt: new Date() }).where(eq(setups.id, id));
    // All status writes pass through here. Re-send the head's config when the
    // write moves the setup into or out of {starting, running} and a setup on
    // that port holds a token. A starting ↔ running flip changes nothing the
    // agent needs, and must not send a frame each time. Best-effort: the
    // status is already written, so a failed lookup is logged, not thrown.
    if (patch.status !== undefined && (previous === undefined || presentsToken(previous) !== presentsToken(patch.status))) {
      try {
        const [row] = await deps.db
          .select({ headNodeId: setups.headNodeId, port: setups.port })
          .from(setups)
          .where(eq(setups.id, id))
          .limit(1);
        if (row !== undefined) await refreshIfTokenOnPort(row.headNodeId, row.port);
      } catch (err) {
        deps.log?.(`setup ${id}: config refresh after a status change failed (${err instanceof Error ? err.message : String(err)}) — the next hello or status change re-sends it`);
      }
    }
  };

  // setupId → headNodeId cache. headNodeId is immutable post-create and setup
  // frames are frequent (per log line), so avoid a DB read per frame.
  const headBySetup = new Map<string, string>();
  const headOf = async (setupId: string): Promise<string | null> => {
    const cached = headBySetup.get(setupId);
    if (cached !== undefined) return cached;
    const [row] = await deps.db
      .select({ head: setups.headNodeId })
      .from(setups)
      .where(eq(setups.id, setupId))
      .limit(1);
    if (!row) return null;
    headBySetup.set(setupId, row.head);
    return row.head;
  };

  // Per-setup log rings (memory; the agent's run log file is the durable copy).
  const logRings = new Map<string, Array<{ seq: number; line: string; ts: number }>>();
  const logClients = new Map<string, Set<Response>>();

  const pushLog = (setupId: string, seq: number, line: string, ts: number): void => {
    const ring = logRings.get(setupId) ?? [];
    ring.push({ seq, line, ts });
    if (ring.length > LOG_RING_LINES) ring.splice(0, ring.length - LOG_RING_LINES);
    logRings.set(setupId, ring);
    for (const res of logClients.get(setupId) ?? []) {
      try {
        res.write(`data: ${JSON.stringify({ seq, line, ts })}\n\n`);
      } catch {
        // Client vanished; the close handler removes it.
      }
    }
  };

  // IR-124: engine output also enters the shared feed, throttled to ≤1 frame
  // per second per setup with identical consecutive lines skipped — the same
  // live-only tradeoff as job-progress (a freshly opened drawer waits for the
  // next line; GET /api/v1/setups/:id/log remains the backfill source).
  // IR-148: while the setup is "starting" (weight loading — the interesting
  // phase) the cap relaxes to ~10 fps; identical-line dedup always applies.
  const FEED_LOG_MIN_MS_RUNNING = 1_000;
  const FEED_LOG_MIN_MS_STARTING = 100;
  const feedLogState = new Map<string, { lastLine: string; lastMs: number }>();
  const nameBySetup = new Map<string, string>();
  const nameOf = async (setupId: string): Promise<string | null> => {
    const cached = nameBySetup.get(setupId);
    if (cached !== undefined) return cached;
    const [row] = await deps.db.select({ name: setups.name }).from(setups).where(eq(setups.id, setupId)).limit(1);
    if (!row) return null;
    nameBySetup.set(setupId, row.name);
    return row.name;
  };
  // Awaited by onDriverLog so frame emission ordering is deterministic (the
  // per-setup throttle state is read-then-write; a fire-and-forget with two
  // DB lookups could reorder under load). Never rejects.
  const emitSharedSetupLog = (setupId: string, nodeId: string, line: string): Promise<void> => {
    return Promise.all([nameOf(setupId), statusOf(setupId)])
      .then(([name, status]) => {
        if (name === null) return;
        const st = feedLogState.get(setupId);
        const nowMs = Date.now();
        const minMs = status === "starting" ? FEED_LOG_MIN_MS_STARTING : FEED_LOG_MIN_MS_RUNNING;
        if (st !== undefined && (st.lastLine === line || nowMs - st.lastMs < minMs)) return;
        feedLogState.set(setupId, { lastLine: line, lastMs: nowMs });
        deps.sse.send({ type: "setup-log", serverTimeMs: nowMs, setupId, nodeId, name, line } satisfies SseEvent);
      })
      .catch(() => {}); // a DB blip on the name/status lookup must not crash the hub
  };

  const announce = (setupId: string, status: SetupStatus, health: SetupInfo["health"], lastError: string | null): void => {
    deps.sse.send({ type: "setup-state", serverTimeMs: Date.now(), setupId, status, health, lastError } satisfies SseEvent);
  };

  // Active transfers: transferId → live state; jobId → [transferId, stageIndex].
  const liveTransfers = new Map<string, { stages: TransferStage[]; setupId: string }>();
  const stageByJob = new Map<string, { transferId: string; index: number }>();
  const stageWaiters = new Map<string, { resolve: (status: string) => void }>();
  /** IRI-178: transfers cancelled while their push stage was being repaired. */
  const cancelDuringRepair = new Set<string>();
  const lastProgressEmit = new Map<string, number>();
  let tickCount = 0;

  const persistStages = async (transferId: string, stages: TransferStage[], status: TransferInfo["status"], finished: boolean): Promise<void> => {
    await deps.db
      .update(setupTransfers)
      .set({ stages: stages as unknown, status, ...(finished ? { finishedAt: new Date() } : {}) })
      .where(eq(setupTransfers.id, transferId));
  };

  const emitStage = (transferId: string, setupId: string, stages: TransferStage[], index: number): void => {
    const stage = stages[index]!;
    deps.sse.send({
      type: "setup-transfer",
      serverTimeMs: Date.now(),
      setupId,
      transferId,
      stageIndex: index,
      stageCount: stages.length,
      label: stage.label,
      nodeId: stage.nodeId,
      jobId: stage.jobId,
      status: stage.status,
      progress: stage.progress,
    } satisfies SseEvent);
  };

  /**
   * Skips what depended on the failed stage `i`: later stages for the same
   * target, and (IRI-177) pushes whose SOURCE is a target that never got the
   * model — and, in turn, what depended on those.
   */
  const skipDependents = (stages: TransferStage[], i: number): void => {
    const failedTarget = stages[i]!.targetId;
    if (failedTarget === null) return;
    const without = new Set([failedTarget]);
    for (let j = i + 1; j < stages.length; j++) {
      const later = stages[j]!;
      if (later.status !== "pending" || later.targetId === null) continue;
      const sameTarget = without.has(later.targetId);
      const lostSource = later.kind === "push" && without.has(later.nodeId);
      if (!sameTarget && !lostSource) continue;
      later.status = "skipped";
      if (lostSource) later.error = "its source did not receive the model";
      without.add(later.targetId);
    }
  };

  const runStages = async (transferId: string, setupId: string, stages: TransferStage[], from: number): Promise<void> => {
    const finalize = async (): Promise<void> => {
      const finalStatus: TransferInfo["status"] = stages.some((s) => s.status === "canceled")
        ? "canceled"
        : stages.some((s) => s.status === "failed")
          ? "failed"
          : "succeeded";
      await persistStages(transferId, stages, finalStatus, true);
      liveTransfers.delete(transferId);
      cancelDuringRepair.delete(transferId);
    };
    for (let i = from; i < stages.length; i++) {
      const stage = stages[i]!;
      if (stage.status !== "pending") continue;
      let jobId: string;
      try {
        jobId = (await deps.jobs.create(stage.nodeId, stage.kind, stage.params)).id;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        stage.status = "failed";
        stage.error = message.includes("active job") ? "busy: a job is already running on this node" : message;
        emitStage(transferId, setupId, stages, i);
        deps.log?.(`transfer ${transferId} stage ${i} failed: ${stage.error}`);
        // Same per-target semantics as a failed stage below: only the failed
        // target's own chain is skipped; other targets keep running.
        skipDependents(stages, i);
        if (stages.every((s) => s.status !== "pending")) break;
        continue;
      }
      // Register the completion waiter before any await: a fast agent can
      // deliver job-done while we are still persisting the stage.
      stage.jobId = jobId;
      stage.status = "running";
      stageByJob.set(jobId, { transferId, index: i });
      const { promise: outcome, resolve: settle } = Promise.withResolvers<string>();
      stageWaiters.set(jobId, { resolve: settle });
      emitStage(transferId, setupId, stages, i);
      await persistStages(transferId, stages, "running", false);
      deps.log?.(`transfer ${transferId} stage ${i}: job ${jobId} (${stage.kind} on ${stage.nodeId})`);

      const result = await outcome;
      // IRI-178: a repaired push re-keyed the stage to its re-run.
      for (const id of new Set([jobId, stage.jobId ?? jobId])) {
        stageByJob.delete(id);
        stageWaiters.delete(id);
      }
      stage.status = result === "succeeded" ? "succeeded" : result === "canceled" ? "canceled" : "failed";
      if (stage.status === "failed" && stage.error === null) stage.error = "transfer job failed";
      emitStage(transferId, setupId, stages, i);
      if (stage.status === "succeeded") continue;

      // A failed/canceled stage stops ITS target's chain — later stages for
      // the same target depend on it; other targets are unaffected.
      skipDependents(stages, i);
      // Finalize only when nothing is left to run anywhere.
      if (stages.every((s) => s.status !== "pending")) break;
    }
    await finalize();
  };

  type PortSnap = {
    model: string | null;
    detected: boolean;
    receivedMs: number;
    /** IRI-189: agent-asserted provenance (`unknown` from older agents). */
    origin: "irori" | "external" | "unknown";
    originSetupId: string | null;
    listener: { pid: number; startTime: number; predatesAgent: boolean } | null;
  };
  const latestPortSnap = (nodeId: string, port: number): PortSnap | null => {
    const entry = deps.rings.latestLlm(nodeId);
    const snap = entry?.ports.find((p) => p.port === port);
    if (!snap || !entry) return null;
    return {
      model: snap.model,
      detected: snap.detected,
      receivedMs: entry.serverTimeMs,
      origin: snap.origin ?? "unknown",
      originSetupId: snap.originSetupId ?? null,
      listener: snap.listener
        ? { pid: snap.listener.pid, startTime: snap.listener.startTime, predatesAgent: snap.listener.predatesAgent === true }
        : null,
    };
  };

  /**
   * IR-151: the hub-side clock of the last settled stop per setup. A kill is
   * not visible to the node's probe until its next pass (default cadence 2 s),
   * so a driver-truth poll landing right after a stop would otherwise promote
   * the row back off a pre-kill snapshot — the "engine won't stop" flicker.
   * Poll truth defers to a just-settled stop for this window.
   */
  const stopSettledMs = new Map<string, number>();
  const STOP_TRUTH_GRACE_MS = 30_000;

  /**
   * Worker rows must reference real spark nodes — not the head itself, not a
   * NAS node, no duplicates. Nothing validated this once and a row shipped
   * with DGX-3 x4 plus the NAS listed twice as a worker.
   */
  const validateWorkers = async (
    workers: Array<{ nodeId: string; role: "worker" }>,
    headNodeId: string,
  ): Promise<void> => {
    const known = new Map((await deps.getNodes()).map((n) => [n.id, n]));
    const seen = new Set<string>();
    for (const worker of workers) {
      if (seen.has(worker.nodeId)) throw new SetupInvalidError(`duplicate worker node ${worker.nodeId}`);
      seen.add(worker.nodeId);
      if (worker.nodeId === headNodeId) throw new SetupInvalidError("the head cannot be its own worker");
      const row = known.get(worker.nodeId);
      if (row === undefined) throw new SetupInvalidError(`unknown worker node ${worker.nodeId}`);
      if (row.kind === "nas") throw new SetupInvalidError(`${row.name} is a NAS node and cannot be a worker`);
    }
  };

  /**
   * IRI-187: which row owns the engine answering (headNodeId, port). The probe
   * names the engine's model, so the row that declares that model owns it —
   * exact before substring, then the most recent start; a never-started row
   * may adopt a hand-started engine that matches it. A known model that no
   * row declares belongs to none. With no readable model the IR-155 rule
   * stands (most recent start; a row that never started owns nothing). A
   * stopped owner still owns it while its engine winds down (IR-191).
   */
  const portOwner = async (
    headNodeId: string,
    port: number,
    probeModel: string | null,
    /** A row whose driver just reported its process gone: not live, whatever
     *  its stored status (it must not keep an engine by being "running"). */
    processGoneId: string | null = null,
    provenance: Pick<PortSnap, "origin" | "originSetupId"> | null = null,
  ): Promise<typeof setups.$inferSelect | null> => {
    const rows = await deps.db
      .select()
      .from(setups)
      .where(and(eq(setups.headNodeId, headNodeId), eq(setups.port, port)));
    // IRI-191: provenance first. The agent knows who launched the listener;
    // a known launcher is the owner whatever the model ids say, and an engine
    // started outside Irori belongs to no setup until one adopts it.
    if (provenance?.origin === "irori") {
      // A setup Irori launched that is no longer on this port (deleted, moved)
      // is still not anyone else's to claim by model id.
      return rows.find((r) => r.id === provenance.originSetupId) ?? null;
    }
    if (provenance?.origin === "external") return null;
    return pickPortEngineOwner(probeModel, rows, (r) => ({
      model: r.model,
      lastStartedAtMs: r.lastStartedAt?.getTime() ?? null,
      live: r.id !== processGoneId && isLiveStatus(r.status),
    }));
  };

  /** True when the probe could read a model id off the port. */
  const modelKnown = (model: string | null | undefined): model is string =>
    typeof model === "string" && model.trim().length > 0;

  /**
   * IR-339 (ADR-0028 §4): the agent says Irori launched the engine on the
   * port for THIS row, so it is the row's own whatever the model ids say. The
   * model gate below only applies to `unknown` provenance (older agents).
   */
  const provenOwn = (snap: PortSnap | null, rowId: string): boolean =>
    snap !== null && snap.detected && snap.origin === "irori" && snap.originSetupId === rowId;

  /** IR-339: what a proven-own engine says when it serves a model id the row
   *  does not declare (a mistyped or copied setup model); null otherwise. */
  const modelMismatchNote = (snap: PortSnap | null, setupModel: string): string | null =>
    snap !== null && modelKnown(snap.model) && !modelIdMatches(snap.model, setupModel)
      ? `serving ${snap.model}; this setup declares ${setupModel}`
      : null;

  /** IR-339 (review F1): a stored note that only described a live engine. It
   *  must give way to the real reason once that engine is gone. */
  const MISMATCH_NOTE_RE = /^serving .+; this setup declares /;
  const isMismatchNote = (note: string | null): boolean => note !== null && MISMATCH_NOTE_RE.test(note);

  /**
   * IRI-188 (ADR-0027): head → port → id of the stopped setup lending its
   * bearer token to that port's probe. An engine started by hand behind a
   * token answers 401, so its model cannot be read and no setup can adopt
   * it — the IRI-187 rule needs the model. A token is lent only while:
   *  - no live setup on the port presents a token of its own, and the live
   *    one (if any) is not healthy;
   *  - the probe sees an engine on the port whose model it cannot read — or
   *    already reads it thanks to the loan, which then stays put until the
   *    setup adopts the engine (it turns running and presents its own token)
   *    or the engine goes away. Without that stickiness the loan would flap:
   *    readable model → withdrawn → unreadable → lent again.
   * The lender is the newest stopped or failed setup holding a token that
   * declares that very port; a token never goes to a port its setup does not
   * name. Recomputed each tick; a change re-sends the head's config.
   */
  const lentPorts = new Map<string, Map<number, string>>();
  /** head → port → `lenderId:envelope` refused because the engine's model read
   *  as one the lender does not declare. Not lent again until the engine goes
   *  away or the lender's token changes (ends the lend → read → withdraw loop). */
  const refusedLoans = new Map<string, Map<number, string>>();

  const recomputeLending = async (headNodeId: string, rows: Array<typeof setups.$inferSelect>): Promise<void> => {
    const onHead = rows.filter((r) => r.headNodeId === headNodeId);
    const previous = lentPorts.get(headNodeId) ?? new Map<number, string>();
    const next = new Map<number, string>();
    const refused = refusedLoans.get(headNodeId) ?? new Map<number, string>();
    refusedLoans.set(headNodeId, refused);
    const refusalKey = (r: { id: string; apiKeyEnc: string | null }): string => `${r.id}:${r.apiKeyEnc ?? ""}`;
    for (const port of new Set(onHead.filter((r) => r.apiKeyEnc !== null).map((r) => r.port))) {
      const onPort = onHead.filter((r) => r.port === port);
      // Never while a stop is under way or settling: the engine answering is
      // the one being stopped, and its own token was just withdrawn.
      if (rowsStopSettling(onPort)) continue;
      const live = onPort.filter((r) => presentsToken(r.status));
      // A live setup with its own token presents it; no loan.
      if (live.some((r) => r.apiKeyEnc !== null)) continue;
      const snap = latestPortSnap(headNodeId, port);
      if (snap?.detected !== true) {
        refused.delete(port); // the engine went away: a new one may be lent to
        continue;
      }
      // IRI-191 (review F6): an engine the agent reports as started outside
      // Irori is nobody's until adopted — no setup's token is lent to it.
      if (snap.origin === "external") continue;
      const eligible = onPort.filter(
        (r) => r.apiKeyEnc !== null && (r.status === "stopped" || r.status === "failed") && refused.get(port) !== refusalKey(r),
      );
      const kept = eligible.find((r) => r.id === previous.get(port));
      if (kept !== undefined && modelKnown(snap.model) && !modelIdMatches(snap.model, kept.model)) {
        refused.set(port, refusalKey(kept));
      }
      // A standing loan holds while the engine answers — the model reads
      // BECAUSE of it — unless the model now reads as one the lender does not
      // declare: the token was opening someone else's engine.
      if (kept !== undefined && !(modelKnown(snap.model) && !modelIdMatches(snap.model, kept.model))) {
        next.set(port, kept.id);
        continue;
      }
      // A healthy live setup (tokenless) needs no loan; nor does a readable engine.
      if (live.some((r) => r.health === "healthy")) continue;
      if (modelKnown(snap.model)) continue;
      const lender = eligible.reduce<typeof eligible[number] | undefined>(
        (best, r) => (best === undefined || r.createdAt.getTime() > best.createdAt.getTime() ? r : best),
        undefined,
      );
      if (lender !== undefined) next.set(port, lender.id);
    }
    const same = next.size === previous.size && [...next].every(([port, id]) => previous.get(port) === id);
    if (same) return;
    if (next.size === 0) lentPorts.delete(headNodeId);
    else lentPorts.set(headNodeId, next);
    await deps.refreshNodeConfig(headNodeId).catch(() => false);
  };

  /** True while a stop on (headNodeId, port) is inside the IR-151 grace — the
   *  probe's last pass can still show the engine that stop just killed. */
  const portStopSettling = async (headNodeId: string, port: number): Promise<boolean> => {
    const rows = await deps.db
      .select({ id: setups.id, status: setups.status })
      .from(setups)
      .where(and(eq(setups.headNodeId, headNodeId), eq(setups.port, port)));
    return rowsStopSettling(rows);
  };

  /** A stop is under way (`stopping`) or settled inside the IR-151 grace. */
  const rowsStopSettling = (rows: ReadonlyArray<{ id: string; status: string }>): boolean => {
    const now = Date.now();
    return rows.some((r) => r.status === "stopping" || now - (stopSettledMs.get(r.id) ?? 0) < STOP_TRUTH_GRACE_MS);
  };

  /** A probe pass recent enough to act on at Start (F5: rings outlive a
   *  reconnect, so the last pass can predate a reboot). */
  const SNAP_FRESH_MS = 15_000;

  /** Live sibling on the same head port — what refuses a second create/patch/start. */
  const liveRivalOnPort = async (
    headNodeId: string,
    port: number,
    exceptId: string | null,
  ): Promise<typeof setups.$inferSelect | null> => {
    const where =
      exceptId === null
        ? and(eq(setups.headNodeId, headNodeId), eq(setups.port, port))
        : and(eq(setups.headNodeId, headNodeId), eq(setups.port, port), ne(setups.id, exceptId));
    const rows = await deps.db.select().from(setups).where(where);
    return rows.find((o) => isLiveStatus(o.status)) ?? null;
  };

  /** Returns true when it pushed a fresh config-update to the head. */
  const ensurePortAssigned = async (headNodeId: string, port: number): Promise<boolean> => {
    const [row] = await deps.db.select().from(nodes).where(eq(nodes.id, headNodeId)).limit(1);
    if (!row) return false;
    const current = Array.isArray(row.llmPorts) ? (row.llmPorts as Array<{ port: number } | number>) : [];
    const ports = current.map((p) => (typeof p === "number" ? p : p.port));
    if (ports.includes(port)) return false;
    await deps.db
      .update(nodes)
      .set({ llmPorts: [...ports, port].map((p) => ({ port: p, host: "127.0.0.1" })), updatedAt: new Date() })
      .where(eq(nodes.id, headNodeId));
    await deps.refreshNodeConfig(headNodeId);
    return true;
  };

  /** IRI-185: a token as its stored envelope; null stays null. Saving a token
   *  without the hub's ENCRYPTION_KEY is refused — never stored in the clear. */
  const sealApiKey = (apiKey: string | null): string | null => {
    if (apiKey === null) return null;
    if (typeof deps.encryptionKey !== "string" || deps.encryptionKey.length === 0) {
      throw new SetupInvalidError("the hub has no ENCRYPTION_KEY, so a bearer token cannot be stored");
    }
    return encryptSecret(deps.encryptionKey, apiKey);
  };

  /**
   * IRI-050: roles follow serving-setup membership. Derives over ALL setups
   * (head > worker > standalone) but writes only `affected` diffs — manual
   * overrides of unrelated nodes survive until their own membership changes.
   * Pushes a fresh config-update per changed node; offline resolves to false
   * harmlessly (reconnect re-derives via hello). Callers run this BEFORE
   * ensurePortAssigned so its config-update already carries the new role.
   */
  const applyDerivedRoles = async (affected: Iterable<string>): Promise<void> => {
    const [rows, allNodes] = await Promise.all([
      deps.db.select({ head: setups.headNodeId, nodes: setups.nodes }).from(setups),
      deps.getNodes(),
    ]);
    const nodeIds = new Set(allNodes.map((n) => n.id));
    const derived = deriveNodeRoles(
      rows.map((row) => ({ headNodeId: row.head, nodes: toNodes(row.nodes) })),
      nodeIds,
    );
    const current = new Map(allNodes.map((n) => [n.id, n.role]));
    const changed = diffNodeRoles(derived, current, new Set(affected));
    for (const [id, role] of changed) {
      await deps.db.update(nodes).set({ role, updatedAt: new Date() }).where(eq(nodes.id, id));
      await deps.refreshNodeConfig(id);
    }
  };

  /** IRI-191: when each setup last adopted an engine. A probe pass received
   *  before then still says `external` (it predates the agent's record) and
   *  must not undo the adoption (review F8). */
  const adoptedAtMs = new Map<string, number>();
  /** Rows with an automatic adoption in flight (review F2). */
  const autoAdopting = new Set<string>();
  /** Review N1: the engine (pid:startTime) each row already tried to adopt
   *  automatically — never retried, whether it succeeded or failed. */
  const autoAdoptTried = new Map<string, string>();

  /**
   * IRI-191: take over the engine started outside Irori on the row's port —
   * the agent records that exact listener with the setup's scripts (nothing
   * spawned). `auto` = the row was already serving it by model before the
   * agent reported provenance (rollout of IRI-189, review F2).
   */
  const adoptEngine = async (row: typeof setups.$inferSelect, opts: { auto: boolean }): Promise<void> => {
    if (!deps.online().has(row.headNodeId)) throw new SetupOfflineError("head node agent is offline");
    const claim = claimAck(row.id, ACK_TIMEOUT_MS, "head agent did not acknowledge the adoption");
    if (claim === null) throw new SetupBusyError(BUSY_MESSAGE);
    try {
      await adoptClaimed(row, opts, claim.promise, claim.sent);
    } finally {
      claim.release();
    }
  };

  const adoptClaimed = async (
    row: typeof setups.$inferSelect,
    opts: { auto: boolean },
    ackPromise: Promise<{ ok: boolean; error: string | null }>,
    markSent: () => void,
  ): Promise<void> => {
    const head = await deps.getNode(row.headNodeId);
    const where = head?.name ?? "the head node";
    if (deps.supportsProvenance?.(row.headNodeId) !== true) {
      throw new SetupStartError(`the agent on ${where} predates engine provenance — update the agent, then adopt`);
    }
    if (row.captureProxy === true) {
      // Review F9: the capture proxy must bind the port before the engine.
      throw new SetupStartError("a setup with usage capture cannot adopt an engine — its proxy must start before the engine; stop the engine and Start the setup");
    }
    const rival = await liveRivalOnPort(row.headNodeId, row.port, row.id);
    if (rival !== null) {
      throw new SetupStartError(`port ${row.port} on ${where} is in use by setup "${rival.name}" — nothing to adopt`);
    }
    // Only what the agent saw within the last pass: an engine started
    // outside Irori, serving this setup's model, with a resolved listener.
    const snap = latestPortSnap(row.headNodeId, row.port);
    if (snap === null || Date.now() - snap.receivedMs >= SNAP_FRESH_MS || !snap.detected) {
      throw new SetupStartError(`nothing answers port ${row.port} on ${where} — nothing to adopt`);
    }
    if (snap.origin !== "external" || snap.listener === null) {
      throw new SetupStartError(`the engine on port ${row.port} on ${where} was not started outside Irori — nothing to adopt`);
    }
    if (!modelIdMatches(snap.model, row.model)) {
      const what = modelKnown(snap.model) ? snap.model : "an engine whose model cannot be read";
      throw new SetupStartError(`port ${row.port} on ${where} serves ${what}, not ${shortName(row.model)} — adopt refused`);
    }
    const storedStart = scriptArgsSchema.safeParse(row.scriptStartArgs);
    const storedStop = scriptArgsSchema.safeParse(row.scriptStopArgs);
    if (!storedStart.success || !storedStop.success) {
      throw new SetupStartError("the stored start/stop command arguments are not valid — edit the setup and save it again");
    }
    const env = scriptEnv(row);

    const runId = randomUUID();
    await deps.db.insert(setupRuns).values({ id: runId, setupId: row.id, status: "running", pid: snap.listener.pid });
    const sent = deps.sendToNode(row.headNodeId, {
      type: "setup-adopt",
      setupId: row.id,
      runId,
      scriptStart: row.scriptStart,
      scriptStop: row.scriptStop,
      scriptStartArgs: storedStart.data,
      scriptStopArgs: storedStop.data,
      env,
      servePort: row.port,
      expect: snap.listener,
    });
    if (!sent) {
      await deps.db.update(setupRuns).set({ status: "failed", endedAt: new Date() }).where(eq(setupRuns.id, runId));
      throw new SetupOfflineError("head agent is not connected");
    }
    markSent(); // the ack timeout runs from here (review D3)
    const ack = await ackPromise;
    if (!ack.ok) {
      await deps.db.update(setupRuns).set({ status: "failed", endedAt: new Date() }).where(eq(setupRuns.id, runId));
      throw new SetupStartError(ack.error ?? "adoption refused");
    }
    adoptedAtMs.set(row.id, Date.now());
    if (opts.auto) {
      deps.log?.(`setup ${row.name}: adopted the engine it was already serving on :${row.port} (engine provenance now reported by the agent)`);
      return;
    }
    await updateRow(row.id, { status: "running", health: "healthy", lastError: null, lastStartedAt: new Date() });
    announce(row.id, "running", "healthy", null);
  };

  /** start() after the agent-request slot is claimed (review N4). */
  const startClaimed = async (
    row: typeof setups.$inferSelect,
    ackPromise: Promise<{ ok: boolean; error: string | null }>,
    markSent: () => void,
  ): Promise<SetupInfo> => {
    // IR-155 / IRI-186: several setups may describe one head port, but only
    // one may serve it. A second start would fight the live engine for the
    // port (and the capture proxy for its port). Refuse instead.
    const rival = await liveRivalOnPort(row.headNodeId, row.port, row.id);
    if (rival !== null) {
      const head = await deps.getNode(row.headNodeId);
      throw new SetupStartError(
        `port ${row.port} on ${head?.name ?? "the head node"} is in use by setup "${rival.name}" — stop it before starting this one, or pick another port`,
      );
    }
    // IRI-186/187: an engine no live setup accounts for already answers the
    // port. When it serves this setup's model, adopt it instead of launching
    // a second process that could only fail to bind; otherwise refuse. A
    // stop that just settled on this port may still show in the probe's
    // last pass, so that window launches as before.
    const snapNow = latestPortSnap(row.headNodeId, row.port);
    const snapFresh = snapNow !== null && Date.now() - snapNow.receivedMs < SNAP_FRESH_MS;
    // An `external` verdict names a different process than any Irori engine,
    // so a just-settled stop cannot make it stale: checked even in the grace.
    if (snapFresh && snapNow.detected && (snapNow.origin === "external" || !(await portStopSettling(row.headNodeId, row.port)))) {
      const owner = await portOwner(row.headNodeId, row.port, snapNow.model, null, snapNow);
      // IR-339: this row's own Irori-launched engine is adopted whatever the
      // model ids say (the mismatch rides the note), never refused.
      if (owner?.id === row.id && (modelIdMatches(snapNow.model, row.model) || provenOwn(snapNow, row.id))) {
        const note = provenOwn(snapNow, row.id) ? modelMismatchNote(snapNow, row.model) : null;
        await updateRow(row.id, { status: "running", health: "healthy", lastError: note, lastStartedAt: new Date() });
        announce(row.id, "running", "healthy", note);
        const [adopted] = await deps.db.select().from(setups).where(eq(setups.id, row.id)).limit(1);
        return toInfoWithRun(adopted!);
      }
      const head = await deps.getNode(row.headNodeId);
      const what = modelKnown(snapNow.model) ? snapNow.model : "another engine";
      if (snapNow.origin === "external") {
        throw new SetupStartError(
          `port ${row.port} on ${head?.name ?? "the head node"} is held by ${what}, started outside Irori — ${
            modelIdMatches(snapNow.model, row.model) ? "adopt it from this setup, or stop it first" : "stop it first, or pick another port"
          }`,
        );
      }
      throw new SetupStartError(
        `port ${row.port} on ${head?.name ?? "the head node"} is already answering ${what} — stop that engine first, or pick another port`,
      );
    }

    // IRI-184: an agent that predates script arguments would drop them and
    // run the bare script (`service.sh` with no subcommand). Refuse instead.
    // Reads tolerate a malformed stored list; a start must not, because
    // dropping the list is the same silent bare-script run.
    const storedStart = scriptArgsSchema.safeParse(row.scriptStartArgs);
    const storedStop = scriptArgsSchema.safeParse(row.scriptStopArgs);
    if (!storedStart.success || !storedStop.success) {
      throw new SetupStartError("the stored start/stop command arguments are not valid — edit the setup and save it again");
    }
    const startArgs = storedStart.data;
    const stopArgs = storedStop.data;
    if ((startArgs.length > 0 || stopArgs.length > 0) && deps.supportsScriptArgs?.(row.headNodeId) !== true) {
      const head = await deps.getNode(row.headNodeId);
      throw new SetupStartError(
        `the agent on ${head?.name ?? "the head node"} predates start/stop command arguments — update the agent, then start`,
      );
    }

    const envCfg = envExportsSchema.parse(row.env);
    // Refuse fast: a MODEL_PATH start resolves on the head's local store via
    // `modelctl path --local`; when the model was never staged there the
    // agent refuses after we already recorded a run row. Check here instead
    // — staging stays the explicit "Stage transfers" action.
    if (envCfg.modelPath) {
      const staged = new Set(await deps.jobs.presentNodesFor(row.model));
      if (!staged.has(row.headNodeId)) {
        const head = await deps.getNode(row.headNodeId);
        throw new SetupStartError(
          `${shortName(row.model)} is not staged on ${head?.name ?? "the head node"} — stage transfers first, then start`,
        );
      }
    }
    const env = scriptEnv(row);

    await ensurePortAssigned(row.headNodeId, row.port);

    const runId = randomUUID();
    await deps.db.insert(setupRuns).values({ id: runId, setupId: row.id, status: "running" });
    const sent = deps.sendToNode(row.headNodeId, {
      type: "setup-start",
      setupId: row.id,
      runId,
      scriptStart: row.scriptStart,
      scriptStop: row.scriptStop,
      scriptStartArgs: startArgs,
      scriptStopArgs: stopArgs,
      env,
      // IRI-189: lets the agent tie the listener that comes up to this start.
      servePort: row.port,
      modelPathName: envCfg.modelPath ? row.model : null,
      capture:
        row.captureProxy === true
          ? { proxyPort: row.port, retention: row.bodyRetention === true ? await readBodyRetention(deps.db) : null }
          : null,
    });
    if (!sent) {
      await deps.db.update(setupRuns).set({ status: "failed", endedAt: new Date() }).where(eq(setupRuns.id, runId));
      await updateRow(row.id, { status: "failed", lastError: "head agent is not connected" });
      throw new SetupOfflineError("head agent is not connected");
    }
    markSent(); // the ack timeout runs from here (review D3)

    const ack = await ackPromise;

    if (!ack.ok) {
      await deps.db.update(setupRuns).set({ status: "failed", endedAt: new Date() }).where(eq(setupRuns.id, runId));
      await updateRow(row.id, { status: "failed", lastError: ack.error ?? "start refused" });
      throw new SetupStartError(ack.error ?? "start refused");
    }
    await updateRow(row.id, { status: "starting", health: "starting", lastError: null, lastStartedAt: new Date() });
    announce(row.id, "starting", "starting", null);
    const [updated] = await deps.db.select().from(setups).where(eq(setups.id, row.id)).limit(1);
    return toInfoWithRun(updated!);
  };

  /** True while the latest probe pass predates this row's adoption. */
  const predatesAdoption = (rowId: string, snap: { receivedMs: number } | null): boolean =>
    snap !== null && snap.receivedMs <= (adoptedAtMs.get(rowId) ?? Number.NEGATIVE_INFINITY);

  const evaluateHealth = async (row: typeof setups.$inferSelect): Promise<void> => {
    const snap = latestPortSnap(row.headNodeId, row.port);
    if (predatesAdoption(row.id, snap)) return;
    // Review F2/N1/N2: rollout of IRI-189. An engine launched by an older agent
    // outside a scope reads `external` once the node runs a provenance agent.
    // A row that is healthy on it is adopted — only when the agent says the
    // engine predates the running agent (a hand restart after the upgrade
    // never does), and at most once per row and engine. A failed attempt
    // falls through to the normal rules next time.
    const engineKey = snap?.listener ? `${snap.listener.pid}:${snap.listener.startTime}` : null;
    if (
      snap?.detected === true &&
      snap.origin === "external" &&
      snap.listener?.predatesAgent === true &&
      engineKey !== null &&
      autoAdoptTried.get(row.id) !== engineKey &&
      row.status === "running" &&
      row.health === "healthy" &&
      modelIdMatches(snap.model, row.model) &&
      deps.supportsProvenance?.(row.headNodeId) === true &&
      row.captureProxy !== true &&
      !autoAdopting.has(row.id)
    ) {
      autoAdoptTried.set(row.id, engineKey);
      autoAdopting.add(row.id);
      void adoptEngine(row, { auto: true })
        .catch((err: unknown) =>
          deps.log?.(`setup ${row.name}: automatic adoption failed (${err instanceof Error ? err.message : String(err)})`),
        )
        .finally(() => autoAdopting.delete(row.id));
      return;
    }
    if (autoAdopting.has(row.id)) return;
    // IRI-187: the engine answering the port belongs to the row that declares
    // its model (IR-155 when the model cannot be read).
    const owner = snap?.detected === true ? await portOwner(row.headNodeId, row.port, snap.model, null, snap) : null;
    let health = row.health;
    let status: SetupStatus = row.status;
    let lastError = row.lastError;
    if (snap?.detected === true && owner?.id === row.id && (modelIdMatches(snap.model, row.model) || provenOwn(snap, row.id))) {
      health = "healthy";
      status = "running";
      // IR-339: a proven-own engine serving another id stays this row's, flagged.
      lastError = provenOwn(snap, row.id) ? modelMismatchNote(snap, row.model) : null;
    } else if (snap?.detected === true && owner !== null && owner.id !== row.id) {
      // The engine answering this port is a sibling's, never this row's. Only
      // driver truth may stop a row whose own process can still be live (a
      // stale snapshot right after a model swap, a sibling that declares the
      // engine more exactly): flag the wrong engine, keep the status. The
      // driver-truth poll stops the row once its process is gone.
      health = "foreign";
      lastError = `port ${row.port} is served by "${owner.name}" — this setup's own engine is not answering`;
    } else if (snap?.detected === true) {
      // Another engine — one no setup declares, one started outside Irori, or
      // one whose model cannot be read — answers while this row's driver is
      // still live (a driver-truth poll demotes the row once its own process
      // is gone, IRI-187).
      health = "foreign";
      status = "running";
      if (snap.origin === "external") {
        lastError = `port ${row.port} answers ${modelKnown(snap.model) ? snap.model : "an engine"} started outside Irori`;
      }
    } else if (row.health === "healthy") {
      // The engine stopped answering (crash, manual kill): demote until it
      // answers again — the probe is the source of truth for health.
      health = "timeout";
      if (lastError === null || isMismatchNote(lastError)) lastError = `engine stopped answering on port ${row.port}`;
    } else if (row.lastStartedAt !== null && Date.now() - row.lastStartedAt.getTime() > row.startupTimeoutMs) {
      health = "timeout";
      if (lastError === null || isMismatchNote(lastError)) {
        lastError = `startup timeout: nothing healthy on port ${row.port} after ${Math.round(row.startupTimeoutMs / 60_000)} min`;
      }
    }
    if (health === row.health && status === row.status && lastError === row.lastError) return;
    await updateRow(row.id, { health, status, lastError });
    announce(row.id, status, health, lastError);
  };

  return {
    async list() {
      const rows = await deps.db.select().from(setups).orderBy(setups.createdAt);
      const runs = await latestRunIds(rows.map((r) => r.id));
      return rows.map((row) => toInfo(row, runs.get(row.id) ?? null));
    },

    async get(id) {
      const [row] = await deps.db.select().from(setups).where(eq(setups.id, id)).limit(1);
      return row ? toInfoWithRun(row) : null;
    },

    async create(input) {
      await validateWorkers(input.nodes, input.headNodeId);
      // IRI-186: saving never checks the port. Several setups may describe one
      // head port (alternative configs); only one may serve it, and start()
      // enforces that.
      const [row] = await deps.db
        .insert(setups)
        .values({
          name: input.name,
          kind: input.kind,
          model: input.model,
          port: input.port,
          headNodeId: input.headNodeId,
          nodes: input.nodes,
          scriptStart: input.scriptStart,
          scriptStop: input.scriptStop,
          scriptStartArgs: input.scriptStartArgs,
          scriptStopArgs: input.scriptStopArgs,
          apiKeyEnc: sealApiKey(input.apiKey ?? null),
          env: input.env,
          captureProxy: input.captureProxy,
          bodyRetention: input.bodyRetention,
        })
        .returning();
      if (!row) throw new Error("setup insert returned no row");
      nameBySetup.set(row.id, row.name);
      // IRI-050: membership changed — head + workers re-derive BEFORE the
      // port push so its config-update carries the new role.
      await applyDerivedRoles([row.headNodeId, ...toNodes(row.nodes).map((n) => n.nodeId)]);
      // The head's LLM probe must watch the script-defined port from now on.
      // (IRI-185: a new row is stopped, so its token is not presented yet —
      // it goes out when the setup is started, through updateRow, or when it
      // is lent to an engine already answering the port, IRI-188.)
      await ensurePortAssigned(row.headNodeId, row.port);
      return toInfo(row);
    },

    async patch(id, patch) {
      const [row] = await deps.db.select().from(setups).where(eq(setups.id, id)).limit(1);
      if (!row) throw new SetupNotFoundError("setup not found");
      if (patch.nodes !== undefined) await validateWorkers(patch.nodes, row.headNodeId);
      if (patch.name !== undefined) nameBySetup.set(id, patch.name);
      await updateRow(id, {
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.port !== undefined ? { port: patch.port } : {}),
        ...(patch.nodes !== undefined ? { nodes: patch.nodes } : {}),
        ...(patch.scriptStart !== undefined ? { scriptStart: patch.scriptStart } : {}),
        ...(patch.scriptStop !== undefined ? { scriptStop: patch.scriptStop } : {}),
        ...(patch.scriptStartArgs !== undefined ? { scriptStartArgs: patch.scriptStartArgs } : {}),
        ...(patch.scriptStopArgs !== undefined ? { scriptStopArgs: patch.scriptStopArgs } : {}),
        ...(patch.apiKey !== undefined ? { apiKeyEnc: sealApiKey(patch.apiKey) } : {}),
        // IR-370: an env without `custom` keeps the stored variables.
        ...(patch.env !== undefined ? { env: { ...patch.env, custom: patch.env.custom ?? envExportsSchema.parse(row.env).custom } } : {}),
        ...(patch.captureProxy !== undefined ? { captureProxy: patch.captureProxy } : {}),
        ...(patch.bodyRetention !== undefined ? { bodyRetention: patch.bodyRetention } : {}),
      });
      if (patch.nodes !== undefined) {
        // IRI-050: membership changed both ways — old ∪ new members plus the
        // head re-derive, before any port-change config-update (same reason
        // as create).
        const oldIds = toNodes(row.nodes).map((n) => n.nodeId);
        await applyDerivedRoles([row.headNodeId, ...oldIds, ...patch.nodes.map((n) => n.nodeId)]);
      }
      let pushed = false;
      if (patch.port !== undefined && patch.port !== row.port) {
        pushed = await ensurePortAssigned(row.headNodeId, patch.port);
      }
      // IRI-185: a changed token, or a live setup moving between ports, takes
      // effect on the next probe — no agent restart. Unconditional on purpose:
      // which token a port presents depends on its siblings too, and a spare
      // config-update costs nothing.
      const tokenTouched = patch.apiKey !== undefined && (patch.apiKey !== null || row.apiKeyEnc !== null);
      const portMoved = patch.port !== undefined && patch.port !== row.port;
      if ((tokenTouched || portMoved) && !pushed) await deps.refreshNodeConfig(row.headNodeId);
      const [updated] = await deps.db.select().from(setups).where(eq(setups.id, id)).limit(1);
      return toInfoWithRun(updated!);
    },

    async remove(id) {
      const [row] = await deps.db.select().from(setups).where(eq(setups.id, id)).limit(1);
      if (!row) throw new SetupNotFoundError("setup not found");
      if (row.status === "starting" || row.status === "running" || row.status === "stopping") {
        throw new SetupBusyError("stop the setup before removing it");
      }
      await deps.db.delete(setups).where(eq(setups.id, id));
      headBySetup.delete(id);
      // (IRI-188: a removed row that was lending its token stops lending at
      // the next tick, which re-sends the head's config.)
      // IRI-050: freed members re-derive over the surviving setups — a node
      // still claimed elsewhere keeps its role (head-over-worker precedence).
      await applyDerivedRoles([row.headNodeId, ...toNodes(row.nodes).map((n) => n.nodeId)]);
    },

    async start(id) {
      const [row] = await deps.db.select().from(setups).where(eq(setups.id, id)).limit(1);
      if (!row) throw new SetupNotFoundError("setup not found");
      if (row.status === "starting" || row.status === "running" || row.status === "stopping") {
        throw new SetupBusyError(`setup is ${row.status}`);
      }
      if (!deps.online().has(row.headNodeId)) throw new SetupOfflineError("head node agent is offline");
      // Review F7/N4: one agent request per setup at a time — acks carry no kind.
      const claim = claimAck(row.id, ACK_TIMEOUT_MS, "head agent did not acknowledge the start");
      if (claim === null) throw new SetupBusyError(BUSY_MESSAGE);
      try {
        return await startClaimed(row, claim.promise, claim.sent);
      } finally {
        claim.release();
      }
    },

    async adopt(id) {
      const [row] = await deps.db.select().from(setups).where(eq(setups.id, id)).limit(1);
      if (!row) throw new SetupNotFoundError("setup not found");
      if (row.status === "starting" || row.status === "running" || row.status === "stopping") {
        throw new SetupBusyError(`setup is ${row.status}`);
      }
      await adoptEngine(row, { auto: false });
      const [updated] = await deps.db.select().from(setups).where(eq(setups.id, id)).limit(1);
      return toInfoWithRun(updated!);
    },

    async stop(id) {
      const [row] = await deps.db.select().from(setups).where(eq(setups.id, id)).limit(1);
      if (!row) throw new SetupNotFoundError("setup not found");
      // IR-151: no early return on status === "stopped". A daemonizing recipe
      // can leave a serving engine outside the recorded group with a false
      // stopped row (pre-probe-truth); forwarding anyway reaches the agent's
      // retained record, which runs stop.sh and kills the real engine. The
      // agent answers harmlessly when its driver holds no record.
      const wasStopped = row.status === "stopped";
      if (!deps.online().has(row.headNodeId)) {
        // A stopped row on an unreachable head has nothing to forward (the
        // probe that would flag a ghost engine comes from that same agent) —
        // keep the pre-IR-151 no-op instead of a 409. A running row still
        // reports the offline head.
        if (wasStopped) return toInfoWithRun(row);
        throw new SetupOfflineError("head node agent is offline");
      }
      // Two concurrent stops (double click, two tabs, a retry) must not
      // overwrite each other's ack slot: the loser would hang for the full
      // timeout and then persist a bogus "did not acknowledge" lastError on a
      // row whose stop succeeded.
      if (pending.has(row.id)) throw new SetupBusyError(BUSY_MESSAGE);

      // 20 s: the agent's fallback deadline for the recorded group; the stop
      // script itself gets +30 s on top (see SetupDriver.stop). The pending
      // ack slot is registered BEFORE the frame goes out — a fast agent can
      // answer within the updateRow await below.
      const { promise, resolve } = Promise.withResolvers<{ ok: boolean; error: string | null }>();
      const timer = setTimeout(() => {
        // Only this request's slot: a later stop (after this one settled or
        // timed out) owns the map entry now.
        if (pending.get(row.id)?.timer === timer) pending.delete(row.id);
        resolve({ ok: false, error: "head agent did not acknowledge the stop" });
      }, STOP_ACK_TIMEOUT_MS);
      pending.set(row.id, { resolve, timer });

      const sent = deps.sendToNode(row.headNodeId, { type: "setup-stop", setupId: row.id, gracefulMs: 20_000 });
      if (!sent) {
        settleAck(row.id, false, "head agent is not connected");
        throw new SetupOfflineError("head agent is not connected");
      }

      await updateRow(id, { status: "stopping" });
      const ack = await promise;
      // "setup is not running" from an already-stopped row is the harmless
      // no-record answer (IR-151) — settle clean, not with a bogus lastError.
      const harmless = wasStopped && !ack.ok && ack.error === "setup is not running";
      const stopError = ack.ok || harmless ? null : (ack.error ?? "stop failed");

      await updateRow(id, { status: "stopped", health: null, lastError: stopError });
      const [latest] = await deps.db
        .select({ id: setupRuns.id })
        .from(setupRuns)
        .where(and(eq(setupRuns.setupId, row.id), eq(setupRuns.status, "running")))
        .orderBy(desc(setupRuns.startedAt))
        .limit(1);
      if (latest) {
        await deps.db.update(setupRuns).set({ status: "stopped", endedAt: new Date() }).where(eq(setupRuns.id, latest.id));
      }
      announce(row.id, "stopped", null, stopError);
      const [updated] = await deps.db.select().from(setups).where(eq(setups.id, id)).limit(1);
      return toInfoWithRun(updated!);
    },

    async onDriverAck(msg, senderNodeId) {
      const head = await headOf(msg.setupId);
      if (head === null || head !== senderNodeId) return;
      settleAck(msg.setupId, msg.ok, msg.error ?? null);
    },

    async validateScripts(nodeId, scripts) {
      if (!deps.online().has(nodeId)) throw new SetupOfflineError("node agent is offline");
      const validateId = randomUUID();
      const sent = deps.sendToNode(nodeId, { type: "setup-validate", validateId, scripts });
      if (!sent) throw new SetupOfflineError("node agent is not connected");
      const { promise, resolve } = Promise.withResolvers<Array<{ script: string; ok: boolean; error: string | null }>>();
      const timer = setTimeout(() => {
        pendingValidate.delete(validateId);
        resolve(scripts.map((script) => ({ script, ok: false, error: "agent did not answer the validation" })));
      }, 10_000);
      pendingValidate.set(validateId, { resolve, timer, nodeId });
      return promise;
    },

    onValidateResult(msg, senderNodeId) {
      const entry = pendingValidate.get(msg.validateId);
      if (!entry || entry.nodeId !== senderNodeId) return;
      clearTimeout(entry.timer);
      pendingValidate.delete(msg.validateId);
      entry.resolve(msg.results.map((r) => ({ script: r.script, ok: r.ok, error: r.error ?? null })));
    },

    async onDriverEvent(msg, senderNodeId) {
      const [row] = await deps.db.select().from(setups).where(eq(setups.id, msg.setupId)).limit(1);
      if (!row) return;
      if (row.headNodeId !== senderNodeId) return;
      headBySetup.set(row.id, row.headNodeId);

      if (msg.runId !== null) {
        const runStatus = msg.state === "failed" ? "failed" : msg.state === "stopped" ? "stopped" : "running";
        await deps.db
          .update(setupRuns)
          .set({ status: runStatus, exitCode: msg.exitCode, pid: msg.pid, pgid: msg.pgid })
          .where(eq(setupRuns.id, msg.runId));
      }

      // While a stop is settling, stop() owns the final state — a late
      // "stopping" event must not overwrite the settled "stopped". Only a
      // "stopped" event settles it (also heals an ack lost to a server
      // restart mid-stop).
      if (row.status === "stopping") {
        if (msg.state !== "stopped") return;
        await updateRow(row.id, { status: "stopped", health: null });
        announce(row.id, "stopped", null, row.lastError);
        return;
      }

      let status: SetupStatus = row.status;
      let health = row.health;
      let probePromoted = false;
      let foreignNote: string | null = null;
      /** IR-339: the note for a proven-own engine (undefined = no say). */
      let ownNote: string | null | undefined;
      let adoptedAt: Date | null = null;
      switch (msg.state) {
        case "starting":
          status = "starting";
          break;
        case "running":
          // A running row stays running on a health flag (a stale snapshot
          // after a model swap must not read as a fresh start).
          status = health === "healthy" || row.status === "running" ? "running" : "starting";
          break;
        case "stopped": {
          // The start script completed on its own or a poll reported: only a
          // start's own exit (exitCode set) may promote via the probe.
          if (msg.exitCode !== null) {
            const snap = latestPortSnap(row.headNodeId, row.port);
            // Review N2: an engine the agent says was started outside Irori is
            // not this start's, whatever model it serves.
            if (
              snap !== null &&
              snap.detected &&
              snap.origin !== "external" &&
              (modelIdMatches(snap.model, row.model) || provenOwn(snap, row.id))
            ) {
              status = "running";
              health = "healthy";
              // IR-339: a daemonizing start's own engine with a mismatched id
              // is flagged, never silently stopped.
              if (provenOwn(snap, row.id)) ownNote = modelMismatchNote(snap, row.model);
            } else {
              status = "stopped";
              health = null;
            }
          } else {
            // Poll truth or stop completion. IR-151: a daemonizing recipe
            // (docker run -d + readiness wait, script exits 0) leaves the
            // engine OUTSIDE the recorded group — pgid-only poll truth would
            // demote a serving engine forever (tick only re-probes
            // starting|running rows). The probe is the source of truth for
            // the engine: if it still answers with the declared model, keep
            // (or restore) running; a different engine answers as foreign.
            // Only when nothing answers does the poll demote. A stop that
            // settled inside the grace window always demotes — the node's
            // probe may still hold the pre-kill snapshot.
            const inStopGrace = Date.now() - (stopSettledMs.get(row.id) ?? 0) < STOP_TRUTH_GRACE_MS;
            const snap = latestPortSnap(row.headNodeId, row.port);
            // IRI-191 (review F2/F8): a pass older than this row's adoption, or
            // an automatic adoption still in flight, leaves the row as it is.
            if ((predatesAdoption(row.id, snap) || autoAdopting.has(row.id)) && row.status === "running") return;
            // IRI-187: this row's own process is gone, so it may only claim an
            // engine that serves ITS model — a daemonized recipe (IR-151) or an
            // engine started by hand, even for a row that never started. Another
            // model answering is someone else's engine: the row is stopped,
            // never "running" on a foreign engine. A row that was already
            // running keeps an engine whose model cannot be read (an engine
            // behind a token it does not hold reads as detected, model unread).
            const owner = snap?.detected === true ? await portOwner(row.headNodeId, row.port, snap.model, row.id, snap) : null;
            const mine = !inStopGrace && snap !== null && snap.detected && owner?.id === row.id;
            if (mine && (modelIdMatches(snap.model, row.model) || provenOwn(snap, row.id))) {
              status = "running";
              health = "healthy";
              if (provenOwn(snap, row.id)) ownNote = modelMismatchNote(snap, row.model);
              // An adopted engine counts as this row's start (owner ties).
              if (row.status !== "running") adoptedAt = new Date();
              // Mirror evaluateHealth: the engine answering clears the stale
              // "stopped answering" note.
              probePromoted = true;
            } else if (mine && !modelKnown(snap.model) && row.status === "running") {
              status = "running";
              health = "foreign";
            } else {
              status = "stopped";
              health = null;
              if (row.status !== "stopped" && snap?.detected === true && snap.origin === "external") {
                foreignNote = `port ${row.port} answers ${modelKnown(snap.model) ? snap.model : "an engine"} started outside Irori — this setup's own engine is not running`;
              } else if (row.status !== "stopped" && snap?.detected === true && modelKnown(snap.model) && !modelIdMatches(snap.model, row.model)) {
                foreignNote = `port ${row.port} answers ${snap.model}, which is not this setup's model — this setup's own engine is not running`;
              }
            }
          }
          break;
        }
        case "failed":
          status = "failed";
          break;
      }
      const lastError =
        msg.error ??
        foreignNote ??
        (status === "failed"
          ? "driver reported failure"
          : ownNote !== undefined
            ? ownNote
            : probePromoted
              ? null
              : // IR-339 (review F1): a demoted row drops a note about an engine it no longer has.
                status === "stopped" && isMismatchNote(row.lastError)
                ? null
                : row.lastError);
      // Driver-truth polls repeat every 15 s; re-announcing an unchanged state
      // floods the feed with identical lines (and rewrites the row for nothing).
      if (status === row.status && health === row.health && lastError === row.lastError) return;
      await updateRow(row.id, { status, health, lastError, ...(adoptedAt !== null ? { lastStartedAt: adoptedAt } : {}) });
      announce(row.id, status, health, lastError);
    },

    async onDriverLog(msg, senderNodeId) {
      const head = await headOf(msg.setupId);
      if (head === null || head !== senderNodeId) return;
      pushLog(msg.setupId, msg.seq, msg.line, msg.ts);
      await emitSharedSetupLog(msg.setupId, head, msg.line);
    },

    attachLog(res, setupId) {
      res.status(200);
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "keep-alive");
      res.flushHeaders();
      for (const entry of logRings.get(setupId) ?? []) {
        res.write(`data: ${JSON.stringify(entry)}\n\n`);
      }
      const clients = logClients.get(setupId) ?? new Set();
      clients.add(res);
      logClients.set(setupId, clients);
      res.on("close", () => clients.delete(res));
    },

    async tick() {
      tickCount++;
      const online = deps.online();
      const rows = await deps.db.select().from(setups);
      for (const row of rows) {
        if (!online.has(row.headNodeId)) continue;
        if (row.status === "starting" || row.status === "running") {
          await evaluateHealth(row);
        }
        // Driver-truth poll: heals drift after agent/server restarts.
        if (tickCount % DRIVER_POLL_EVERY === 0) {
          deps.sendToNode(row.headNodeId, { type: "setup-status", setupId: row.id });
        }
      }
      // IRI-188: after health settled, so a row that just turned live is seen.
      // Rows are re-read: evaluateHealth may have changed statuses above.
      const fresh = await deps.db.select().from(setups);
      const heads = new Set([...fresh.map((r) => r.headNodeId), ...lentPorts.keys()]);
      for (const headNodeId of heads) {
        if (!online.has(headNodeId)) continue;
        await recomputeLending(headNodeId, fresh);
      }
    },

    async transfers(setupId) {
      const rows = await deps.db
        .select()
        .from(setupTransfers)
        .where(eq(setupTransfers.setupId, setupId))
        .orderBy(desc(setupTransfers.createdAt))
        .limit(20);
      return rows.map((row) => ({
        id: row.id,
        setupId: row.setupId,
        status: row.status as TransferInfo["status"],
        stages: toStages(row.stages),
        createdAt: row.createdAt.toISOString(),
        finishedAt: iso(row.finishedAt),
      }));
    },

    async createTransfer(setupId, targetNodeIds) {
      const [row] = await deps.db.select().from(setups).where(eq(setups.id, setupId)).limit(1);
      if (!row) throw new SetupNotFoundError("setup not found");
      if (targetNodeIds.length === 0) throw new Error("no target nodes given");

      const modelEntry = await deps.jobs.findModel(row.model);
      const holderIds = new Set(await deps.jobs.presentNodesFor(row.model));
      const allNodes = await deps.getNodes();
      const byId = new Map(allNodes.map((n) => [n.id, n]));
      // Same NAS-first store policy as the download queue (IRI-014); the
      // transfer stages run later, so no online filter here.
      const nasNode = pickStoreNode(allNodes);
      const online = deps.online();

      const stages: TransferStage[] = [];
      const pushStage = (label: string, targetId: string | null, nodeId: string, kind: string, params: Record<string, unknown>): void => {
        stages.push({ label, targetId, nodeId, kind, params, jobId: null, status: "pending", progress: null, error: null });
      };

      // IRI-173: a target that sees the store link as a directory cannot
      // sync-local — it waits for a push, else an HF download.
      const linkHidden = new Set<string>();
      for (const targetId of targetNodeIds) {
        const node = byId.get(targetId);
        if (node === undefined || node.nasRoot === null) continue;
        // IRI-175: a node whose reported modelctl is 0.25.1+ reads the update
        // journal, so a hidden link is no reason to avoid the sync there.
        const version = (await deps.getSyncModelctlVersion?.(targetId, node.cacheUser ?? null).catch(() => null)) ?? null;
        if (!syncNeedsVisibleLink(version)) continue;
        const view = (await deps.getStoreView?.(targetId).catch(() => null)) ?? null;
        if (storeLinkVisible(view, modelEntry?.name ?? shortName(row.model)) === false) linkHidden.add(targetId);
      }

      // IRI-177 (ADR-0024): a push never uses the LAN. A target is pushed to
      // only from a node with an up fabric path to it; no topology = no push.
      const topology = (await deps.getTopology?.().catch(() => null)) ?? null;
      const usable = (id: string): boolean => {
        const n = byId.get(id);
        return n !== undefined && n.enabled && online.has(id);
      };
      /** Nodes that hold the model now or will once their planned stage ran. */
      const sources = new Set([...holderIds].filter(usable));
      const pending = new Set<string>();
      for (const targetId of targetNodeIds) {
        const target = byId.get(targetId);
        if (!target) {
          pushStage("unknown node", targetId, targetId, "noop", {});
          const last = stages[stages.length - 1]!;
          last.status = "skipped";
          last.error = "node not found";
          continue;
        }
        if (!holderIds.has(targetId)) pending.add(targetId);
      }
      const canSync = (id: string): boolean => {
        const n = byId.get(id);
        return n !== undefined && modelEntry !== null && n.nasRoot !== null && !linkHidden.has(id);
      };
      const planSync = (id: string): void => {
        pushStage(`NAS → ${byId.get(id)!.name} (sync)`, id, id, "sync-local", { name: row.model });
        pending.delete(id);
        if (usable(id)) sources.add(id);
      };
      // Waves: a target cabled to a source is pushed to and becomes a source
      // for the next wave, so a model reaches a node two hops away through
      // the target between them. The CX7 push beats the SMB store hop (IR-100).
      const planPushWaves = (): void => {
        for (;;) {
          // One wave: every target a current source reaches. The targets it
          // feeds become sources only for the NEXT wave, and a node that
          // already holds the model is preferred over one that will only
          // hold it after its own stage — so no target waits on a chain
          // when a real holder is cabled to it.
          const wave: string[] = [];
          for (const targetId of [...pending]) {
            if (topology === null) continue;
            const ready = [...sources];
            const sourceId =
              rankPushSources(topology, targetId, ready.filter((id) => holderIds.has(id)))[0] ?? rankPushSources(topology, targetId, ready)[0];
            if (sourceId === undefined) continue;
            const target = byId.get(targetId)!;
            // IR-101: dial the destination's cache user so the remote receive
            // lands in that user's HF cache (modelctl ssh user == cache owner).
            // The hub rewrites the host to the fabric addresses at dispatch.
            pushStage(`${byId.get(sourceId)!.name} → ${target.name} (push)`, targetId, sourceId, "push", {
              name: row.model,
              hosts: [target.cacheUser ? `${target.cacheUser}@${target.host}` : target.host],
              jobs: PUSH_STREAMS_DEFAULT,
            });
            pending.delete(targetId);
            wave.push(targetId);
          }
          if (wave.length === 0) return;
          for (const id of wave) if (usable(id)) sources.add(id);
        }
      };
      // The store node's own sync is a local disk copy and always stays.
      if (nasNode !== null && pending.has(nasNode.id) && canSync(nasNode.id)) planSync(nasNode.id);
      planPushWaves();
      // Targets no push reaches sync from the store (the only transfer
      // allowed on Ethernet), then may feed further pushes.
      for (const targetId of [...pending]) if (canSync(targetId)) planSync(targetId);
      planPushWaves();
      // Last resorts for what is left.
      for (const targetId of [...pending]) {
        const target = byId.get(targetId)!;
        if (linkHidden.has(targetId)) {
          // IRI-173/IRI-174: nothing to push from, the node cannot sync, and
          // an HF download here would write the store through its mount
          // (ADR-0023). Say so instead of planning a job the hub refuses.
          // Failed, not skipped: nothing reached this target, and the
          // transfer must not read as succeeded.
          pushStage(`${target.name} (no route)`, targetId, targetId, "noop", {});
          const last = stages[stages.length - 1]!;
          last.status = "failed";
          last.error = STORE_LINK_HIDDEN_REASON;
          continue;
        }
        if (modelEntry === null) {
          // Not in the store: chain the HF download (wizard's "chained HF
          // download when the NAS lacks it").
          if (nasNode !== null && nasNode.id !== targetId) {
            pushStage(`HF → ${nasNode.name} (download)`, targetId, nasNode.id, "download-queue", {
              downloads: [{ source: row.model, name: shortName(row.model) }],
              jobs: 4,
            });
            if (target.nasRoot !== null) {
              pushStage(`NAS → ${target.name} (sync)`, targetId, targetId, "sync-local", { name: shortName(row.model) });
              continue;
            }
          }
          pushStage(`HF → ${target.name} (download)`, targetId, targetId, "download", { name: row.model });
          continue;
        }
        pushStage(`HF → ${target.name} (download)`, targetId, targetId, "download", { name: row.model });
      }

      const transferId = randomUUID();
      const now = new Date().toISOString();
      if (stages.length === 0) {
        await deps.db.insert(setupTransfers).values({ id: transferId, setupId, stages: [], status: "succeeded", finishedAt: new Date() });
        return { id: transferId, setupId, status: "succeeded", stages: [], createdAt: now, finishedAt: now };
      }
      await deps.db.insert(setupTransfers).values({ id: transferId, setupId, stages: stages as unknown, status: "running" });
      liveTransfers.set(transferId, { stages, setupId });
      void runStages(transferId, setupId, stages, 0);
      return { id: transferId, setupId, status: "running", stages, createdAt: now, finishedAt: null };
    },

    async cancelTransfer(transferId) {
      const live = [...liveTransfers.entries()].find(([id]) => id === transferId);
      if (!live) return false;
      const [, state] = live;
      const running = state.stages.find((s) => s.status === "running" && s.jobId !== null);
      if (running?.jobId) {
        // IRI-178: a push the hub is repairing has no live job to cancel —
        // remember the request; onPushRemediated honours it.
        if (deps.isPushBeingRepaired?.(running.jobId) === true) cancelDuringRepair.add(transferId);
        else await deps.jobs.cancel(running.jobId);
      }
      // The stage waiter resolves "canceled" via onJobDone.
      return true;
    },

    async onJobOutput(nodeId, jobId, seq, line) {
      void nodeId;
      void seq;
      const ref = stageByJob.get(jobId);
      if (!ref) return;
      const progress = parseTransferProgress(line);
      if (progress === null) return;
      const live = liveTransfers.get(ref.transferId);
      if (!live) return;
      live.stages[ref.index]!.progress = progress;
      const now = Date.now();
      const last = lastProgressEmit.get(ref.transferId) ?? 0;
      if (now - last < PROGRESS_EMIT_MS) return;
      lastProgressEmit.set(ref.transferId, now);
      emitStage(ref.transferId, live.setupId, live.stages, ref.index);
    },

    async onJobDone(nodeId, jobId, status, exitCode) {
      void nodeId;
      void exitCode;
      // Transfer stages first (the waiter chains the next stage), then the
      // generic stage bookkeeping for transfers that were recovered.
      const waiter = stageWaiters.get(jobId);
      if (waiter) {
        // IRI-178: a push the hub is repairing has not failed yet — the
        // stage waits for onPushRemediated (the re-run, or the reason).
        if (status === "failed" && deps.isPushBeingRepaired?.(jobId) === true) return;
        waiter.resolve(status);
        return;
      }
      const ref = stageByJob.get(jobId);
      if (ref) {
        const live = liveTransfers.get(ref.transferId);
        if (live) {
          live.stages[ref.index]!.status = status as TransferStageStatus;
          emitStage(ref.transferId, live.setupId, live.stages, ref.index);
        }
        stageByJob.delete(jobId);
      }
    },

    async onPushRemediated(jobId, outcome) {
      const waiter = stageWaiters.get(jobId);
      const ref = stageByJob.get(jobId);
      if (waiter === undefined || ref === undefined) return; // not a transfer stage
      const live = liveTransfers.get(ref.transferId);
      const stage = live?.stages[ref.index];
      const canceled = cancelDuringRepair.delete(ref.transferId);
      if ("reason" in outcome) {
        if (stage !== undefined && !canceled) stage.error = `push repair stopped: ${outcome.reason}`;
        waiter.resolve(canceled ? "canceled" : "failed");
        return;
      }
      // Move the stage to the re-run before anything else can settle it.
      stageWaiters.delete(jobId);
      stageByJob.delete(jobId);
      stageWaiters.set(outcome.retryJobId, waiter);
      stageByJob.set(outcome.retryJobId, ref);
      if (live === undefined || stage === undefined) return;
      stage.jobId = outcome.retryJobId;
      stage.progress = null;
      emitStage(ref.transferId, live.setupId, live.stages, ref.index);
      deps.log?.(`transfer ${ref.transferId} stage ${ref.index}: push repaired, now job ${outcome.retryJobId}`);
      // The owner cancelled the transfer during the repair: stop the re-run;
      // its job-done settles the stage as canceled.
      if (canceled) {
        await deps.jobs.cancel(outcome.retryJobId);
        return;
      }
      // Never write "running" over a transfer the re-run already finished.
      if (liveTransfers.get(ref.transferId) === live && stage.status === "running") {
        await persistStages(ref.transferId, live.stages, "running", false);
      }
    },

    async engineApiKeys(nodeId) {
      const keys = new Map<number, string>();
      if (typeof deps.encryptionKey !== "string" || deps.encryptionKey.length === 0) return keys;
      const all = await deps.db
        .select({
          id: setups.id,
          port: setups.port,
          status: setups.status,
          apiKeyEnc: setups.apiKeyEnc,
          lastStartedAt: setups.lastStartedAt,
          createdAt: setups.createdAt,
        })
        .from(setups)
        .where(eq(setups.headNodeId, nodeId));
      type Row = (typeof all)[number];
      // One live setup per head port is the rule (IR-155). Rows that predate
      // it can still share one: the most recent start wins, then the newest row.
      const owners = new Map<number, Row>();
      const rank = (r: Row): [number, number] => [r.lastStartedAt?.getTime() ?? -1, r.createdAt.getTime()];
      for (const row of all.filter((r) => presentsToken(r.status))) {
        const current = owners.get(row.port);
        if (current === undefined) {
          owners.set(row.port, row);
          continue;
        }
        const [a, b] = [rank(row), rank(current)];
        if (a[0] > b[0] || (a[0] === b[0] && a[1] > b[1])) owners.set(row.port, row);
      }
      // IRI-188 (ADR-0027, amending ADR-0026 §5): the live owner presents its
      // own token; a port no live setup presents a token for may borrow one
      // from a stopped setup that declares it (see recomputeLending).
      const presenter = new Map<number, Row>();
      for (const [port, owner] of owners) if (owner.apiKeyEnc !== null) presenter.set(port, owner);
      for (const [port, lenderId] of lentPorts.get(nodeId) ?? new Map<number, string>()) {
        if (presenter.has(port)) continue;
        const lender = all.find((r) => r.id === lenderId && r.port === port && r.apiKeyEnc !== null);
        if (lender !== undefined) presenter.set(port, lender);
      }
      for (const [port, row] of presenter) {
        try {
          keys.set(port, decryptSecret(deps.encryptionKey, row.apiKeyEnc!));
        } catch {
          // A rotated ENCRYPTION_KEY or a damaged envelope: the probe goes
          // without a token (the setup reads as it would with none) and the
          // operator re-enters it. The reason is logged without the envelope.
          deps.log?.(`setup ${row.id}: stored bearer token cannot be decrypted — re-enter it in the setup`);
        }
      }
      return keys;
    },

    async recover() {
      const rows = await deps.db.select().from(setupTransfers).where(inArray(setupTransfers.status, ["running"]));
      for (const row of rows) {
        const stages = toStages(row.stages);
        // A stage persisted `running` when the server died must be re-run:
        // leaving it running would skip it (findIndex starts after it) while
        // finalize() would still report the transfer `succeeded`.
        for (const stage of stages) {
          if (stage.status === "running") stage.status = "pending";
        }
        const resumeAt = stages.findIndex((s) => s.status === "pending" || s.status === "queued");
        if (resumeAt === -1) {
          await deps.db.update(setupTransfers).set({ status: "failed", finishedAt: new Date() }).where(eq(setupTransfers.id, row.id));
          continue;
        }
        stages[resumeAt]!.status = "pending";
        for (let i = resumeAt + 1; i < stages.length; i++) {
          if (stages[i]!.status === "queued" || stages[i]!.status === "running") stages[i]!.status = "pending";
        }
        liveTransfers.set(row.id, { stages, setupId: row.setupId });
        void runStages(row.id, row.setupId, stages, resumeAt);
      }
    },
  };
}
