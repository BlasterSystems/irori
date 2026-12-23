import { z } from "zod";
import { netRatesEventSchema } from "./network.js";
import { hardwareSnapshotSchema } from "./snapshot.js";
import { llmEventSchema, llmLiveEventSchema, type LlmEvent, type LlmLiveEvent } from "./llm.js";
import { usagePartMetaSchema, usageRequestSchema } from "./usage.js";

export type { LlmEvent, LlmLiveEvent };

/**
 * Server → browser event hub (SSE, GET /api/v1/events). All events carry a
 * server monotonic receive timestamp for bucketing (ADR-0006).
 */
export const snapshotEventSchema = z.object({
  type: z.literal("snapshot"),
  serverTimeMs: z.number(),
  nodeId: z.string().uuid(),
  snapshot: hardwareSnapshotSchema,
});

export const nodeStatusEventSchema = z.object({
  type: z.literal("node-online").or(z.literal("node-offline")),
  serverTimeMs: z.number(),
  nodeId: z.string().uuid(),
  agentVersion: z.string().nullable(),
});

export const heartbeatEventSchema = z.object({
  type: z.literal("heartbeat"),
  serverTimeMs: z.number(),
});

/** Setup driver/health state changed (M5). */
export const setupStateEventSchema = z.object({
  type: z.literal("setup-state"),
  serverTimeMs: z.number(),
  setupId: z.string().uuid(),
  status: z.enum(["stopped", "starting", "running", "stopping", "failed"]),
  health: z.enum(["starting", "healthy", "foreign", "timeout"]).nullable(),
  lastError: z.string().nullable(),
});

/** IR-124: throttled engine output for the shared telemetry feed — mirror of
 *  the job-progress tradeoff (live-only, ≤1 frame/s per setup, unchanged
 *  lines skipped server-side). */
export const setupLogEventSchema = z.object({
  type: z.literal("setup-log"),
  serverTimeMs: z.number(),
  setupId: z.string().uuid(),
  nodeId: z.string().uuid(),
  name: z.string().min(1),
  line: z.string(),
});

/** One staged-transfer stage changed or progressed (M5). */
export const setupTransferEventSchema = z.object({
  type: z.literal("setup-transfer"),
  serverTimeMs: z.number(),
  setupId: z.string().uuid(),
  transferId: z.string().uuid(),
  stageIndex: z.number().int().nonnegative(),
  stageCount: z.number().int().positive(),
  label: z.string(),
  nodeId: z.string().uuid(),
  jobId: z.string().uuid().nullable(),
  status: z.enum(["pending", "queued", "running", "succeeded", "failed", "canceled", "skipped"]),
  progress: z
    .object({
      bytes: z.number().nullable(),
      percent: z.number().nullable(),
      rateBytesPerSec: z.number().nullable(),
      etaSeconds: z.number().nullable(),
    })
    .nullable(),
});

/** Bench run started/progressed/finished (M6). */
export const benchEventSchema = z.object({
  type: z.literal("bench"),
  serverTimeMs: z.number(),
  runId: z.string().uuid(),
  bench: z.enum(["decode", "prefill", "quality", "tooleval"]),
  nodeId: z.string().uuid(),
  status: z.enum(["running", "completed", "failed", "canceled"]),
  progress: z
    .object({
      phase: z.string(),
      index: z.number().int().nonnegative(),
      total: z.number().int().nonnegative(),
      label: z.string(),
      liveTps: z.number().nullable(),
    })
    .nullable(),
});

/** Job lifecycle (M4/M5 jobs) — `running` on dispatch (IRI-028), then one
 *  terminal frame per settled job. */
export const jobEventSchema = z.object({
  type: z.literal("job"),
  serverTimeMs: z.number(),
  nodeId: z.string().uuid(),
  jobId: z.string().uuid(),
  kind: z.string(),
  status: z.enum(["running", "succeeded", "failed", "canceled"]),
  exitCode: z.number().int().nullable(),
  durationMs: z.number().nullable(),
  // IR-121: params ride the frame so the feed can label the model mid-session
  // (the REST seed already carries them); older hubs omit the field.
  params: z.record(z.string(), z.unknown()).default({}),
});

/** One streamed job-output line, throttled server-side (IRI-028). The full
 *  ring stays in `job_output`; this frame keeps the Activity drawer live. */
export const jobProgressEventSchema = z.object({
  type: z.literal("job-progress"),
  serverTimeMs: z.number(),
  nodeId: z.string().uuid(),
  jobId: z.string().uuid(),
  seq: z.number().int().nonnegative(),
  line: z.string(),
  /** IR-131: parsed transfer progress when the hub could parse the line
   *  (single-stream sync-local/push); absent for raw-only jobs. */
  progress: z
    .object({
      bytes: z.number().nullable(),
      percent: z.number().nullable(),
      rateBytesPerSec: z.number().nullable(),
      etaSeconds: z.number().nullable(),
    })
    .optional(),
});

/** GPU throttle-reason set changed for one card — computed server-side from
 *  consecutive snapshot diffs; `active` empty means the last reason cleared. */
export const thermalEventSchema = z.object({
  type: z.literal("thermal"),
  serverTimeMs: z.number(),
  nodeId: z.string().uuid(),
  gpuIndex: z.number().int().nonnegative(),
  active: z.array(z.string()),
});

/** One captured LLM request (M8) — sent after durable Postgres insert. IR-52:
 *  the live frame carries part metadata only; body bytes stay server-side. */
export const usageEventSchema = z.object({
  type: z.literal("usage"),
  serverTimeMs: z.number(),
  nodeId: z.string().uuid(),
  request: usageRequestSchema.extend({ parts: z.array(usagePartMetaSchema).default([]) }),
});

/** IRI-078: a durable log batch landed for this node — the wake-up the Logs
 *  view tails on. Deliberately a pulse, not the rows: the record is REST
 *  (GET /api/v1/logs?after=), and a flooding engine cannot turn the WS into
 *  a per-line channel. */
export const logUpdateEventSchema = z.object({
  type: z.literal("log-update"),
  serverTimeMs: z.number(),
  nodeId: z.string().uuid(),
  count: z.number().int().nonnegative(),
  /** Highest stored id for the node (tail resume hint; null = none stored). */
  latestId: z.string().regex(/^\d+$/).nullable(),
});

/** IRI-166 (ADR-0021): link-test lifecycle; the row itself is REST. */
export const networkTestEventSchema = z.object({
  type: z.literal("network-test"),
  serverTimeMs: z.number(),
  testId: z.string().uuid(),
  linkId: z.string(),
  status: z.enum(["running", "succeeded", "failed"]),
  stage: z.string().nullable(),
  summary: z.string(),
});
export type NetworkTestEvent = z.infer<typeof networkTestEventSchema>;

/** IRI-069: a health rule opened or cleared (durable journal + live feed). */
export const healthEventSchema = z.object({
  type: z.literal("health"),
  serverTimeMs: z.number(),
  /** null for fleet-scoped rules. */
  nodeId: z.string().uuid().nullable(),
  ruleId: z.string().uuid(),
  ruleName: z.string(),
  metric: z.string(),
  severity: z.string(),
  state: z.literal("open").or(z.literal("clear")),
  summary: z.string(),
});

/** IR-360/361 (ADR-0030): a power-schedule or serving-restore decision for a
 *  node — a feed line and a journal row; the state itself is REST. */
export const powerEventSchema = z.object({
  type: z.literal("power"),
  serverTimeMs: z.number(),
  nodeId: z.string().uuid().nullable(),
  kind: z.enum(["schedule-shutdown", "schedule-busy", "schedule-skipped", "schedule-offline", "schedule-failed", "restore-started", "restore-failed"]),
  summary: z.string().max(500),
});
export type PowerEvent = z.infer<typeof powerEventSchema>;

/**
 * IR-372 (ADR-0002): store-independent hub readiness. Served by GET /readyz
 * and emitted as a `hub-status` SSE transition frame. Values are fixed codes
 * (never credentials or raw driver messages).
 */
export const hubStatusPhaseSchema = z.enum([
  "starting",
  "migrating",
  "retrying",
  "ready",
  "no-database",
]);
export const hubStatusReasonSchema = z.enum([
  "database-unreachable",
  "migration-failed",
  "no-database",
]);
export const hubStatusSchema = z.object({
  ready: z.boolean(),
  phase: hubStatusPhaseSchema,
  reason: hubStatusReasonSchema.nullable(),
  attempt: z.number().int().nonnegative(),
  retryInMs: z.number().int().nonnegative().nullable(),
  version: z.string(),
  tag: z.string().nullable(),
});
export const hubStatusEventSchema = hubStatusSchema.extend({
  type: z.literal("hub-status"),
  serverTimeMs: z.number(),
});
export type HubStatusPhase = z.infer<typeof hubStatusPhaseSchema>;
export type HubStatusReason = z.infer<typeof hubStatusReasonSchema>;
export type HubStatus = z.infer<typeof hubStatusSchema>;
export type HubStatusEvent = z.infer<typeof hubStatusEventSchema>;

export const sseEventSchema = z.discriminatedUnion("type", [
  snapshotEventSchema,
  nodeStatusEventSchema,
  heartbeatEventSchema,
  llmEventSchema,
  // IR-326: capture-derived live figures (ephemeral; excluded from the
  // feed ring and the journal — they have no durable home).
  llmLiveEventSchema,
  setupStateEventSchema,
  setupTransferEventSchema,
  setupLogEventSchema,
  benchEventSchema,
  jobEventSchema,
  jobProgressEventSchema,
  thermalEventSchema,
  usageEventSchema,
  logUpdateEventSchema,
  healthEventSchema,
  powerEventSchema,
  // IRI-164 (ADR-0021): live fabric rates (never journaled).
  netRatesEventSchema,
  // IRI-166: a link test started, advanced or finished (journaled).
  networkTestEventSchema,
  // IR-372: store-independent hub readiness transitions (excluded from the
  // feed ring and the journal, like heartbeat).
  hubStatusEventSchema,
]);

export type SnapshotEvent = z.infer<typeof snapshotEventSchema>;
export type NodeStatusEvent = z.infer<typeof nodeStatusEventSchema>;
export type HeartbeatEvent = z.infer<typeof heartbeatEventSchema>;
export type SseEvent = z.infer<typeof sseEventSchema>;
export type SetupStateEvent = z.infer<typeof setupStateEventSchema>;
export type SetupLogEvent = z.infer<typeof setupLogEventSchema>;
export type SetupTransferEvent = z.infer<typeof setupTransferEventSchema>;
export type BenchEvent = z.infer<typeof benchEventSchema>;
export type JobEvent = z.infer<typeof jobEventSchema>;
export type JobProgressEvent = z.infer<typeof jobProgressEventSchema>;
export type ThermalEvent = z.infer<typeof thermalEventSchema>;
export type UsageEvent = z.infer<typeof usageEventSchema>;
export type LogUpdateEvent = z.infer<typeof logUpdateEventSchema>;
