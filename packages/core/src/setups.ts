import { z } from "zod";
import { engineApiKeySchema } from "./llm.js";

/**
 * Serving setups (M5, SPEC §7): one script pair on the head owns ports and
 * engine config; Irori validates, stages model transfers, supervises, and
 * streams logs. Irori never edits the scripts.
 */

export const setupKindSchema = z.enum(["single", "cluster"]);
export type SetupKind = z.infer<typeof setupKindSchema>;

/** Driver axis (agent truth): the start script's process lifecycle. */
export const setupStatusSchema = z.enum(["stopped", "starting", "running", "stopping", "failed"]);
export type SetupStatus = z.infer<typeof setupStatusSchema>;

/** Health axis (server-computed from the node's LLM probe on the setup port). */
export const setupHealthSchema = z.enum(["starting", "healthy", "foreign", "timeout"]);
export type SetupHealth = z.infer<typeof setupHealthSchema>;

/**
 * Optional env exports for scripts that want them (SPEC §7). modelName/port/
 * modelPath are opt-in flags; extraArgs is exported when non-empty.
 */
export const envExportsSchema = z.object({
  modelName: z.boolean().default(false),
  port: z.boolean().default(false),
  extraArgs: z.string().default(""),
  modelPath: z.boolean().default(false),
});
export type EnvExports = z.infer<typeof envExportsSchema>;

/** Cluster membership beyond the head (head is a column of its own). */
export const setupNodeSchema = z.object({
  nodeId: z.string().uuid(),
  role: z.enum(["worker"]),
});
export type SetupNode = z.infer<typeof setupNodeSchema>;

export const MAX_SETUP_NODES = 8;

export const MAX_SCRIPT_ARGS = 16;
export const MAX_SCRIPT_ARG_LENGTH = 256;

/**
 * IRI-184: ordered arguments for a start/stop script (`service.sh start`).
 * They reach the script as argv entries, never through a shell, so nothing in
 * them is expanded. Control characters are refused (C0, C1 and the Unicode
 * line separators): a NUL cannot ride an argv at all, and anything a viewer
 * breaks lines on would split the driver's one-line log markers.
 */
export const scriptArgsSchema = z
  .array(
    z
      .string()
      .min(1)
      .max(MAX_SCRIPT_ARG_LENGTH)
      .refine((arg) => !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(arg), "arguments cannot contain control characters"),
  )
  .max(MAX_SCRIPT_ARGS);

/** Setup record as served by the API. */
export const setupInfoSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1),
  kind: setupKindSchema,
  /** Catalog model name (NAS catalog or local registration). */
  model: z.string().min(1),
  /** Script-defined serving port on the head — probed for health + env PORT. */
  port: z.number().int().positive(),
  headNodeId: z.string().uuid(),
  /** Workers of a cluster setup; single-node setups have none. */
  nodes: z.array(setupNodeSchema).max(MAX_SETUP_NODES - 1).default([]),
  scriptStart: z.string().min(1),
  scriptStop: z.string().min(1),
  /** IRI-184: argv entries passed after each script path. */
  scriptStartArgs: scriptArgsSchema.default([]),
  scriptStopArgs: scriptArgsSchema.default([]),
  env: envExportsSchema.default({ modelName: false, port: false, extraArgs: "", modelPath: false }),
  /** IRI-185: whether a bearer token is stored for this setup. The token
   *  itself is write-only and never part of any read. */
  apiKeySet: z.boolean().default(false),
  /** M8: engine traffic is served through the agent's capture proxy. */
  captureProxy: z.boolean().default(false),
  /** IR-52: store (deduped) request/response bodies for captured requests. */
  bodyRetention: z.boolean().default(false),
  status: setupStatusSchema,
  health: setupHealthSchema.nullable(),
  lastError: z.string().nullable(),
  /** 15 min default per the wizard review step. */
  startupTimeoutMs: z.number().int().positive().default(15 * 60_000),
  lastStartedAt: z.string().datetime({ offset: true }).nullable().default(null),
  /** IRI-078: newest setup_runs row for this setup — the run key the Logs
   *  view deep-links by (Serve's Logs button). Null when never run. */
  lastRunId: z.string().uuid().nullable().default(null),
  createdAt: z.string().datetime({ offset: true }),
  updatedAt: z.string().datetime({ offset: true }),
});
export type SetupInfo = z.infer<typeof setupInfoSchema>;

export const setupCreateSchema = z.object({
  name: z.string().min(1).max(120),
  kind: setupKindSchema,
  model: z.string().min(1).max(300),
  port: z.number().int().positive().max(65535),
  headNodeId: z.string().uuid(),
  nodes: z.array(setupNodeSchema).max(MAX_SETUP_NODES - 1).default([]),
  scriptStart: z.string().min(1).max(1024),
  scriptStop: z.string().min(1).max(1024),
  scriptStartArgs: scriptArgsSchema.default([]),
  scriptStopArgs: scriptArgsSchema.default([]),
  env: envExportsSchema.default({ modelName: false, port: false, extraArgs: "", modelPath: false }),
  /** IRI-185: bearer token Irori presents to this setup's engine (probe,
   *  benchmarks). Write-only; null or absent = none. */
  apiKey: engineApiKeySchema.nullable().optional(),
  /** M8: route the declared port through the agent capture proxy (ADR-0008). */
  captureProxy: z.boolean().default(false),
  /** IR-52: store deduped request/response bodies (requires captureProxy). */
  bodyRetention: z.boolean().default(false),
});
export type SetupCreateInput = z.infer<typeof setupCreateSchema>;

export const setupPatchSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  port: z.number().int().positive().max(65535).optional(),
  nodes: z.array(setupNodeSchema).max(MAX_SETUP_NODES - 1).optional(),
  scriptStart: z.string().min(1).max(1024).optional(),
  scriptStop: z.string().min(1).max(1024).optional(),
  scriptStartArgs: scriptArgsSchema.optional(),
  scriptStopArgs: scriptArgsSchema.optional(),
  /** IRI-185: a string replaces the token, null clears it, absent keeps it. */
  apiKey: engineApiKeySchema.nullable().optional(),
  env: envExportsSchema.optional(),
  captureProxy: z.boolean().optional(),
  bodyRetention: z.boolean().optional(),
});
export type SetupPatchInput = z.infer<typeof setupPatchSchema>;

/** Agent-reported driver state for one setup (survives server restarts). */
export const setupDriverStateSchema = z.object({
  setupId: z.string().uuid(),
  runId: z.string().uuid().nullable(),
  status: setupStatusSchema,
  exitCode: z.number().int().nullable().default(null),
  pid: z.number().int().positive().nullable().default(null),
  pgid: z.number().int().positive().nullable().default(null),
  startedAt: z.number().nullable().default(null),
  error: z.string().nullable().default(null),
});
export type SetupDriverState = z.infer<typeof setupDriverStateSchema>;

/**
 * One parsed rsync progress2 chunk (" 2,713,533  45%  1.00MB/s  0:00:03").
 * All fields nullable: modelctl prints completion lines without progress
 * (with --jobs ≥ 2) and some lines carry only a subset.
 */
export interface TransferProgress {
  bytes: number | null;
  percent: number | null;
  rateBytesPerSec: number | null;
  etaSeconds: number | null;
}

const NUM_RE = /^[\d.,]+[kKMGT]?$/;

function parseSize(raw: string): number | null {
  const m = /^([\d.,]+)([kKMGT]?)$/.exec(raw);
  if (m === null) return null;
  const value = Number(m[1]!.replace(/,/g, ""));
  if (!Number.isFinite(value)) return null;
  const mult = { "": 1, k: 1024, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 }[m[2]!]!;
  return Math.round(value * mult);
}

function parseEta(raw: string): number | null {
  const m = /^(\d+):(\d{2}):(\d{2})$/.exec(raw);
  if (m === null) return null;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

const RATE_RE = /^([\d.]+)([kKMGT]?)B\/s$/;

/**
 * Parses one transfer progress line emitted by modelctl's rsync invocations
 * (`--info=progress2 --human-readable`). Returns null for any other line
 * (phase banners, completion lines, plain text) — callers just skip those.
 */
export function parseTransferProgress(line: string): TransferProgress | null {
  const tokens = line.trim().split(/\s+/);
  if (tokens.length === 0 || tokens.length > 4) return null;
  const progress: TransferProgress = { bytes: null, percent: null, rateBytesPerSec: null, etaSeconds: null };
  let sawNumber = false;
  for (const token of tokens) {
    if (/^\d{1,3}%$/.test(token)) {
      progress.percent = Number(token.slice(0, -1));
      sawNumber = true;
      continue;
    }
    if (token.endsWith("B/s")) {
      const rate = RATE_RE.exec(token);
      if (rate === null) return null;
      const value = parseSize(rate[1]! + rate[2]!);
      if (value === null) return null;
      progress.rateBytesPerSec = value;
      sawNumber = true;
      continue;
    }
    if (/^\d+:\d{2}:\d{2}$/.test(token)) {
      const eta = parseEta(token);
      if (eta === null) return null;
      progress.etaSeconds = eta;
      sawNumber = true;
      continue;
    }
    if (NUM_RE.test(token)) {
      const size = parseSize(token);
      if (size === null) return null;
      progress.bytes = size;
      sawNumber = true;
      continue;
    }
    return null;
  }
  return sawNumber ? progress : null;
}

/**
 * True when the probe-reported model id refers to the setup's model: one id
 * contains the other, or (IRI-187) both name the same model once an `org/` or
 * path prefix is dropped (`/models/qwen3-8b` vs `Qwen/Qwen3-8B`). This is the
 * one "declares" predicate for health, adoption and port ownership.
 */
export function modelIdMatches(probeModel: string | null | undefined, setupModel: string): boolean {
  if (!probeModel) return false;
  const a = probeModel.trim().toLowerCase();
  const b = setupModel.trim().toLowerCase();
  if (a.length === 0 || b.length === 0) return false;
  return a.includes(b) || b.includes(a) || modelIdExact(probeModel, setupModel);
}

/** The last path segment of a model id, lower-cased (`org/Name` → `name`). */
function modelTail(id: string): string {
  const t = id.trim().toLowerCase();
  const tail = t.split("/").pop() ?? t;
  return tail.length > 0 ? tail : t;
}

/** True when the probe-reported model id names exactly the setup's model
 *  (case-insensitive; an `org/` prefix on either side is ignored). */
export function modelIdExact(probeModel: string | null | undefined, setupModel: string): boolean {
  if (!probeModel || probeModel.trim().length === 0 || setupModel.trim().length === 0) return false;
  return modelTail(probeModel) === modelTail(setupModel);
}

/** What the port-owner rule reads from a setup row. */
export interface PortOwnerView {
  /** The setup's declared model; absent when the caller does not know it. */
  model?: string | null;
  /** Epoch ms of the row's last start; null when it never started. */
  lastStartedAtMs: number | null;
  /** True while the row is starting, running or stopping (its own driver may
   *  hold the engine). Absent = not known, treated as not live. */
  live?: boolean;
}

/**
 * IRI-187: which of the setups declaring one head port owns the engine that
 * answers it. The probe names the engine's model, so ownership follows it:
 *
 *  - a known probe model goes to the setup that declares it. A live setup
 *    that declares it wins over one that is not live (an engine Irori
 *    launched is never handed to a parked sibling); then an exact match
 *    before a substring one; then the most recent start, live first on a tie.
 *    A never-started row is still eligible (a hand-started engine is adopted by
 *    the setup that describes it). A known model that no setup declares is
 *    owned by none: it is an unmanaged engine, never "a wrong engine" of
 *    whichever setup ran last.
 *  - with no readable model (an auth-protected engine without its token, a
 *    backend that does not name its model) or no candidate model to compare,
 *    the IR-155 rule stands: the most recent start owns it, a row that never
 *    started owns nothing.
 */
export function pickPortEngineOwner<T>(
  probeModel: string | null | undefined,
  candidates: readonly T[],
  view: (candidate: T) => PortOwnerView,
): T | null {
  const newest = (rows: readonly T[]): T | null => {
    let best: T | null = null;
    let bestMs = Number.NEGATIVE_INFINITY;
    let bestLive = false;
    for (const row of rows) {
      const v = view(row);
      const ms = v.lastStartedAtMs ?? Number.NEGATIVE_INFINITY;
      const live = v.live === true;
      if (best === null || ms > bestMs || (ms === bestMs && live && !bestLive)) {
        best = row;
        bestMs = ms;
        bestLive = live;
      }
    }
    return best;
  };
  const known = typeof probeModel === "string" && probeModel.trim().length > 0;
  const comparable = candidates.filter((c) => {
    const m = view(c).model;
    return typeof m === "string" && m.trim().length > 0;
  });
  if (known && comparable.length > 0) {
    const matching = comparable.filter((c) => modelIdMatches(probeModel, view(c).model!));
    const liveMatching = matching.filter((c) => view(c).live === true);
    const pool = liveMatching.length > 0 ? liveMatching : matching;
    const exact = pool.filter((c) => modelIdExact(probeModel, view(c).model!));
    return newest(exact.length > 0 ? exact : pool);
  }
  return newest(candidates.filter((c) => view(c).lastStartedAtMs !== null));
}

/**
 * Chip state shown on cards: the driver axis crossed with health. `failed`
 * covers both a dead driver and a startup timeout; `foreign` means another
 * engine answers the port (nothing was stopped).
 */
export type SetupChip = "healthy" | "starting" | "stopping" | "stopped" | "failed" | "foreign";

export function setupChip(setup: { status: SetupStatus; health: SetupHealth | null }): SetupChip {
  switch (setup.status) {
    case "stopped":
      return "stopped";
    case "failed":
      return "failed";
    case "stopping":
      return "stopping";
    case "starting":
      return "starting";
    case "running":
      if (setup.health === "healthy") return "healthy";
      if (setup.health === "foreign") return "foreign";
      if (setup.health === "timeout") return "failed";
      return "starting";
  }
}

/* ── Staged transfers (wizard placement + card progress) ─────────────────── */

export const transferStageStatusSchema = z.enum([
  "pending",
  "queued",
  "running",
  "succeeded",
  "failed",
  "canceled",
  "skipped",
]);
export type TransferStageStatus = z.infer<typeof transferStageStatusSchema>;

export const transferStageSchema = z.object({
  label: z.string(),
  /** Node the model lands on (null for pure store stages). */
  targetId: z.string().uuid().nullable().default(null),
  nodeId: z.string().uuid(),
  kind: z.string().min(1),
  params: z.record(z.string(), z.unknown()).default({}),
  jobId: z.string().uuid().nullable().default(null),
  status: transferStageStatusSchema,
  progress: z
    .object({
      bytes: z.number().nullable(),
      percent: z.number().nullable(),
      rateBytesPerSec: z.number().nullable(),
      etaSeconds: z.number().nullable(),
    })
    .nullable()
    .default(null),
  error: z.string().nullable().default(null),
});
export type TransferStage = z.infer<typeof transferStageSchema>;

export const setupTransferSchema = z.object({
  id: z.string().uuid(),
  setupId: z.string().uuid(),
  status: z.enum(["running", "succeeded", "failed", "canceled"]),
  stages: z.array(transferStageSchema),
  createdAt: z.string().datetime({ offset: true }),
  finishedAt: z.string().datetime({ offset: true }).nullable(),
});
export type SetupTransfer = z.infer<typeof setupTransferSchema>;
