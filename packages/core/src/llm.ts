import { z } from "zod";

export const LLM_BACKENDS = [
  "vllm",
  "llama.cpp",
  "sglang",
  "exl3",
  "tensorfold",
  "q27",
  "lmstudio",
  "ollama",
  "ds4",
  // IR-328: the pico-dgx-ds4 front-end (dsfront) — owned_by "dsgb10".
  "dsgb10",
  // IR-338: the Atlas engine — owned_by "atlas-*", `atlas_*` Prometheus family.
  "atlas",
  "unknown",
] as const;

export const llmBackendSchema = z.enum(LLM_BACKENDS);
export type LlmBackend = z.infer<typeof llmBackendSchema>;

/**
 * One LLM port on a node. Rates/queue/KV/latency come from engine counters
 * or /metrics where published; anything the engine does not publish is null
 * ("not detected"), never zero. Workers send detection-only probes.
 */
/** IRI-189: who started the engine answering a probed port. */
export const engineOriginSchema = z.enum(["irori", "external", "unknown"]);
export type EngineOrigin = z.infer<typeof engineOriginSchema>;

/** IRI-189: identity of the process listening on a probed port. */
export const engineListenerSchema = z.object({
  pid: z.number().int().positive(),
  /** Process start time in clock ticks since boot (/proc/<pid>/stat field 22):
   *  with the pid, it tells a restarted process from the one recorded. */
  startTime: z.number().int().nonnegative(),
  /** LISTEN socket inode — changes whenever a new listener binds the port. */
  inode: z.number().int().nonnegative(),
  /** systemd scope unit the process runs in (`irori-setup-…`), if any. */
  scope: z.string().nullable().default(null),
  /** Docker container id from the process's cgroup, if any. */
  container: z.string().nullable().default(null),
  /** IRI-191: the engine (its container, if any) started before the agent
   *  now running — evidence it may come from an older agent (rollout). */
  predatesAgent: z.boolean().default(false),
});
export type EngineListener = z.infer<typeof engineListenerSchema>;

export const llmPortSnapshotSchema = z.object({
  port: z.number().int().positive(),
  /** Probe target host — usually 127.0.0.1 (the agent's own node). */
  host: z.string().min(1).default("127.0.0.1"),
  backend: llmBackendSchema,
  /** false = nothing answered on this port (still reported, so panels show idle). */
  detected: z.boolean(),
  model: z.string().nullable().default(null),
  decodeTps: z.number().nonnegative().nullable().default(null),
  prefillTps: z.number().nonnegative().nullable().default(null),
  queueRunning: z.number().int().nonnegative().nullable().default(null),
  queueWaiting: z.number().int().nonnegative().nullable().default(null),
  kvCachePct: z.number().min(0).max(100).nullable().default(null),
  ttftP95Ms: z.number().nonnegative().nullable().default(null),
  /** TTFT mean from an engine summary (no histogram); null when the engine
   *  publishes p95 instead, or publishes neither. */
  ttftMeanMs: z.number().nonnegative().nullable().default(null),
  e2eP95Ms: z.number().nonnegative().nullable().default(null),
  itlP95Ms: z.number().nonnegative().nullable().default(null),
  /** Engine-specific extras (e.g. TensorFold prefill/decode split), verbatim. */
  engineMeta: z.record(z.string(), z.unknown()).nullable().default(null),
  /** Cumulative token counters where the engine publishes them (M7 ledger).
   *  Null counters mean "this backend does not expose it" — the ledger
   *  records coverage and never guesses a zero. */
  tokens: z
    .object({
      generated: z.number().nonnegative().nullable().default(null),
      prompt: z.number().nonnegative().nullable().default(null),
      cached: z.number().nonnegative().nullable().default(null),
    })
    .nullable()
    .default(null),
  probedAtMs: z.number().nonnegative(),
  /**
   * IRI-189: the process listening on the port, resolved by the agent from
   * procfs (LISTEN socket inode → owning pid). Identity only — never the
   * command line or environment, which can hold secrets. null = nothing
   * listens, or the agent could not resolve it.
   */
  listener: engineListenerSchema.nullable().default(null),
  /**
   * IRI-189: did Irori start the engine on this port?
   *  - `irori`: the listener is in a setup's scope unit, is the agent's own
   *    capture proxy for a setup, or is the identity the agent recorded when
   *    that setup's start came up (daemonized and Docker recipes);
   *  - `external`: a listener Irori did not start (e.g. started by hand,
   *    even with the same model);
   *  - `unknown`: no listener resolved, or an agent that predates IRI-189.
   */
  origin: engineOriginSchema.default("unknown"),
  /** IRI-189: the setup whose engine it is, when `origin` is `irori`. */
  originSetupId: z.string().min(1).nullable().default(null),
});

export type LlmPortSnapshot = z.infer<typeof llmPortSnapshotSchema>;

/** Agent → server LLM probe message (separate cadence from hardware snapshots). */
export const llmMsgSchema = z.object({
  type: z.literal("llm"),
  schemaVersion: z.number().int().nonnegative(),
  agentVersion: z.string().min(1),
  ports: z.array(llmPortSnapshotSchema),
});

export type LlmMsg = z.infer<typeof llmMsgSchema>;

/** Server → browser event. */
export const llmEventSchema = z.object({
  type: z.literal("llm"),
  serverTimeMs: z.number(),
  nodeId: z.string().uuid(),
  ports: z.array(llmPortSnapshotSchema),
});

export type LlmEvent = z.infer<typeof llmEventSchema>;

/* ── IR-325/326: ephemeral capture-derived live figures ───────────────────── */

/**
 * One port's live figures from the agent's capture proxy (IR-325). Ephemeral:
 * never persisted, never rolled up, never journaled (the net-rates rule).
 * Nulls mean "no sample in the window", never zero.
 */
export const llmLivePortSchema = z.object({
  port: z.number().int().positive(),
  host: z.string().min(1).default("127.0.0.1"),
  windowSec: z.number().int().positive(),
  inFlight: z.number().int().nonnegative(),
  requests: z.number().int().nonnegative(),
  errors: z.number().int().nonnegative(),
  /** Requests that carried TTFT — the percentile denominator. */
  timedRequests: z.number().int().nonnegative(),
  /** Requests that carried a decode rate — the per-stream denominator. */
  decodeRequests: z.number().int().nonnegative(),
  /** Uncontended requests behind the prefill estimate. */
  prefillRequests: z.number().int().nonnegative(),
  decodeTpsPerStream: z.number().nonnegative().nullable().default(null),
  decodeTpsTotal: z.number().nonnegative().nullable().default(null),
  ttftP50Ms: z.number().nonnegative().nullable().default(null),
  ttftP95Ms: z.number().nonnegative().nullable().default(null),
  prefillTps: z.number().nonnegative().nullable().default(null),
});
export type LlmLivePort = z.infer<typeof llmLivePortSchema>;

/** Agent → server: the agent's capture-proxy live block, at the probe cadence. */
export const llmLiveMsgSchema = z.object({
  type: z.literal("llm-live"),
  schemaVersion: z.number().int().nonnegative(),
  agentVersion: z.string().min(1),
  ports: z.array(llmLivePortSchema),
});
export type LlmLiveMsg = z.infer<typeof llmLiveMsgSchema>;

/** Server → browser event (SSE only). */
export const llmLiveEventSchema = z.object({
  type: z.literal("llm-live"),
  serverTimeMs: z.number(),
  nodeId: z.string().uuid(),
  ports: z.array(llmLivePortSchema),
});
export type LlmLiveEvent = z.infer<typeof llmLiveEventSchema>;

export const MAX_ENGINE_API_KEY_LENGTH = 512;

/**
 * IRI-185 (ADR-0026): the bearer token Irori presents on its own calls to an
 * engine (probe, benchmarks). Visible ASCII only — it becomes an HTTP header
 * value, where a space would split the credential and a CR/LF would end the
 * header. It reaches an agent only inside config-update — never a job param,
 * a bench config or any frame the hub stores (the HF-token rule, IRI-019).
 */
export const engineApiKeySchema = z
  .string()
  .min(1)
  .max(MAX_ENGINE_API_KEY_LENGTH)
  .regex(/^[\x21-\x7e]+$/, "the token may only contain visible ASCII characters, without spaces");

/** The node itself, as a probe or benchmark target. Engine bearer tokens are
 *  sent to these hosts only (ADR-0026). */
export function isLoopbackHost(host: string): boolean {
  // `[::1]` is the form a URL accepts; a bare `::1` cannot be probed at all.
  const h = host.toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "[::1]";
}

/** Per-port probe assignment delivered via config-update. */
export const llmPortAssignmentSchema = z.object({
  port: z.number().int().positive(),
  host: z.string().min(1).default("127.0.0.1"),
});

export type LlmPortAssignment = z.infer<typeof llmPortAssignmentSchema>;
