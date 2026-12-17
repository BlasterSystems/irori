import { z } from "zod";
import { isAuditRedactedKey } from "./audit.js";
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

/** C0, C1 and the Unicode line separators: what a viewer breaks lines on,
 *  plus the NUL neither an argv nor an environment can carry. */
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

export const MAX_CUSTOM_ENV_VARS = 32;
export const MAX_CUSTOM_ENV_NAME_LENGTH = 128;
export const MAX_CUSTOM_ENV_VALUE_LENGTH = 1024;

/** Names Irori sets or clears itself: a custom value would fight it or be
 *  silently lost in the cache-user wrap (ADR-0011). */
const IRORI_ENV_NAMES: ReadonlySet<string> = new Set([
  "PORT",
  "MODEL_NAME",
  "MODEL_PATH",
  "EXTRA_ARGS",
  "HOME",
  "USER",
  "LOGNAME",
  "PATH",
  "HF_HOME",
  "HF_HUB_CACHE",
  "XDG_STATE_HOME",
]);
/** The agent hands this env to `systemd-run`/`runuser` while still root, so
 *  names that steer the loader, libc or systemd act on root's process. */
const LAUNCHER_ENV_NAME = /^(?:LD_|GLIBC_|SYSTEMD_|DBUS_)|^GCONV_PATH$/;
const SECRET_ENV_NAME = /_(?:TOKEN|API_KEY|SECRET|PASSWORD)$/i;

/** A name as error text shows it: one long enough to wrap is cut. */
const shownName = (name: string): string => (name.length > 32 ? `${name.slice(0, 32)}…` : name);

/**
 * IR-370: why a custom variable's name is refused, or null when it is usable.
 * The one rule set behind the API's 400 and the wizard's field errors.
 */
export function customEnvNameError(name: string): string | null {
  const shown = shownName(name);
  if (name === "") return "a variable needs a name";
  if (name.length > MAX_CUSTOM_ENV_NAME_LENGTH) {
    return `${shown}: names are at most ${MAX_CUSTOM_ENV_NAME_LENGTH} characters`;
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    return `${JSON.stringify(shown)}: names use letters, digits and _ only, and cannot start with a digit`;
  }
  if (name === "__proto__") return `${shown}: this name is reserved`;
  if (IRORI_ENV_NAMES.has(name) || name.startsWith("IRORI_")) return `${shown}: Irori sets or clears this variable itself`;
  if (LAUNCHER_ENV_NAME.test(name)) return `${shown}: this variable would also change the launcher that runs the script`;
  if (isAuditRedactedKey(name) || SECRET_ENV_NAME.test(name)) {
    return `${shown}: looks like a secret, and values are plain text — keep it in a file`;
  }
  return null;
}

/** IR-370: why a custom variable's value is refused, or null. Names the
 *  variable and never quotes the value. */
export function customEnvValueError(name: string, value: unknown): string | null {
  const shown = shownName(name);
  if (typeof value !== "string") return `${shown}: the value must be text`;
  if (value.length > MAX_CUSTOM_ENV_VALUE_LENGTH) return `${shown}: values are at most ${MAX_CUSTOM_ENV_VALUE_LENGTH} characters`;
  if (CONTROL_CHARS.test(value)) return `${shown}: the value cannot contain control characters or line breaks`;
  // An unpaired surrogate has no UTF-8 form: Postgres refuses it.
  if (/\p{Surrogate}/u.test(value)) return `${shown}: the value contains an invalid character`;
  return null;
}

/**
 * IR-370: custom variables as accepted on input. Checked entry by entry so
 * every refusal names its variable. A name→value map, not a list: the audit
 * redaction works on keys.
 */
export const customEnvSchema = z.custom<Record<string, string>>().superRefine((raw: unknown, ctx) => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    ctx.addIssue({ code: "custom", message: "custom variables must be an object of name: value" });
    return;
  }
  const entries = Object.entries(raw);
  if (entries.length > MAX_CUSTOM_ENV_VARS) {
    ctx.addIssue({ code: "custom", message: `at most ${MAX_CUSTOM_ENV_VARS} custom variables (got ${entries.length})` });
    return;
  }
  for (const [name, value] of entries) {
    const message = customEnvNameError(name) ?? customEnvValueError(name, value);
    if (message !== null) ctx.addIssue({ code: "custom", path: [name.slice(0, MAX_CUSTOM_ENV_NAME_LENGTH)], message });
  }
});

/**
 * Optional env exports for scripts that want them (SPEC §7). modelName/port/
 * modelPath are opt-in flags; extraArgs is exported when non-empty; custom
 * (IR-370) holds the operator's own variables, passed literally. This is the
 * stored/read shape: `custom` is not re-judged here, so a rule added later can
 * never make a saved setup unreadable — the hub checks it again at start.
 */
export const envExportsSchema = z.object({
  modelName: z.boolean().default(false),
  port: z.boolean().default(false),
  extraArgs: z.string().default(""),
  modelPath: z.boolean().default(false),
  custom: z.record(z.string(), z.string()).default({}),
});
export type EnvExports = z.infer<typeof envExportsSchema>;

/** Env as accepted on create: absent `custom` means none. */
const envCreateSchema = envExportsSchema.extend({ custom: customEnvSchema.default({}) });
/** Env as accepted on patch: absent `custom` keeps the stored variables, so a
 *  client that does not know the field cannot erase them. */
const envPatchSchema = envExportsSchema.extend({ custom: customEnvSchema.optional() });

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
      .refine((arg) => !CONTROL_CHARS.test(arg), "arguments cannot contain control characters"),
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
  env: envExportsSchema.default({ modelName: false, port: false, extraArgs: "", modelPath: false, custom: {} }),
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
  env: envCreateSchema.default({ modelName: false, port: false, extraArgs: "", modelPath: false, custom: {} }),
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
  env: envPatchSchema.optional(),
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
