import { z } from "zod";
import { usagePartMetaSchema, usageRequestSchema } from "./usage.js";
import { currencySchema } from "./currency.js";

/**
 * Usage API contracts (M8): server → browser response shapes for the four
 * Usage pages, parsed by shared zod schemas on both sides.
 */

export const USAGE_RANGES = ["1h", "24h", "7d", "30d", "90d"] as const;
export const usageRangeSchema = z.enum(USAGE_RANGES);
export type UsageRange = (typeof USAGE_RANGES)[number];

/** Buckets read per range (no minute usage buckets — hour floor is 1h). */
export function usageGranularity(range: UsageRange): "hour" | "day" {
  return range === "30d" || range === "90d" ? "day" : "hour";
}

export function usageRangeMs(range: UsageRange): number {
  switch (range) {
    case "1h":
      return 3_600_000;
    case "24h":
      return 24 * 3_600_000;
    case "7d":
      return 7 * 86_400_000;
    case "30d":
      return 30 * 86_400_000;
    case "90d":
      return 90 * 86_400_000;
  }
}

const nullableNumber = z.number().nullable();
const nullableInt = z.number().int().nullable();

/** One raw stored request as served to the UI (nodeId + receive time added). */
export const usageRequestRowSchema = usageRequestSchema.extend({
  nodeId: z.string().uuid(),
  /** Server receive time (bucketing key). */
  receivedAtMs: z.number(),
  /** Stored part metadata (no gz); empty until retention stores bodies. */
  parts: z.array(usagePartMetaSchema).default([]),
  /** IRI-074: read-time priced cost (minor units); 0 when unpriced. */
  costMinor: z.number().int().nonnegative().default(0),
});

export type UsageRequestRow = z.infer<typeof usageRequestRowSchema>;

/** One bucket point of the activity/token series (model folded). */
export const usageSeriesPointSchema = z.object({
  t: z.string(),
  requests: z.number().int(),
  errors: z.number().int(),
  promptTokens: z.number(),
  completionTokens: z.number(),
  cachedTokens: z.number(),
  reasoningTokens: z.number(),
  totalTokens: z.number(),
  ttftP50Ms: nullableNumber,
  ttftP95Ms: nullableNumber,
  decodeTps: nullableNumber,
  /** IRI-072: bucket cost in minor units; 0 when unpriced (kpis.costCurrency
   *  null tells the two apart). Absent on pre-IRI-072 hubs. */
  costMinor: z.number().int().nonnegative().default(0),
});

export const usageTokenMixRowSchema = z.object({
  model: z.string(),
  requests: z.number().int(),
  errors: z.number().int(),
  promptTokens: z.number(),
  completionTokens: z.number(),
  cachedTokens: z.number(),
  reasoningTokens: z.number(),
  totalTokens: z.number(),
  costMinor: z.number().int().nonnegative().default(0),
});

export const usageOverviewResponseSchema = z.object({
  range: usageRangeSchema,
  granularity: z.enum(["hour", "day"]),
  kpis: z.object({
    requests: z.number().int(),
    errors: z.number().int(),
    promptTokens: z.number(),
    completionTokens: z.number(),
    cachedTokens: z.number(),
    reasoningTokens: z.number(),
    totalTokens: z.number(),
    ttftP50Ms: nullableNumber,
    ttftP95Ms: nullableNumber,
    decodeTps: nullableNumber,
  }),
  series: z.array(usageSeriesPointSchema),
  tokenMix: z.array(usageTokenMixRowSchema),
  /** IRI-070: quarantined (schema-rejected) captures in range — a warn chip,
   *  never silent loss. Absent on pre-IRI-070 hubs (old web defaults 0). */
  rejected: z.number().int().nonnegative().default(0),
  /** IRI-072: fleet cost over the window (minor units of `costCurrency`);
   *  `costCurrency` null = no pricing configured (cost 0 means unpriced). */
  costMinor: z.number().int().nonnegative().default(0),
  costCurrency: currencySchema.nullable().default(null),
});

export type UsageOverviewResponse = z.infer<typeof usageOverviewResponseSchema>;

/* ── IR-323: short-window live KPIs over raw rows ─────────────────────────── */

/** Default live window: short enough to read as "now", long enough to smooth
 *  a single request's decode rate. */
export const USAGE_LIVE_DEFAULT_WINDOW_S = 60;
export const USAGE_LIVE_MIN_WINDOW_S = 10;
export const USAGE_LIVE_MAX_WINDOW_S = 3600;

export const usageLiveQuerySchema = z.object({
  windowSec: z.coerce
    .number()
    .int()
    .min(USAGE_LIVE_MIN_WINDOW_S)
    .max(USAGE_LIVE_MAX_WINDOW_S)
    .default(USAGE_LIVE_DEFAULT_WINDOW_S),
  nodeId: z.string().uuid().optional(),
  model: z.string().min(1).max(300).optional(),
});
export type UsageLiveQuery = z.infer<typeof usageLiveQuerySchema>;

/**
 * IR-323: true percentiles over raw `llm_requests` for a short window (the
 * bucket overview's p95 is a weighted mean of per-bucket p95s). Decode is
 * reported in both semantics the UI needs: per-stream (token-weighted mean
 * of per-request rates) and total (tokens the endpoint produced per second).
 * Nulls mean "no sample", never zero.
 */
export const usageLiveResponseSchema = z.object({
  windowSec: z.number().int().positive(),
  /** Window start (ISO) — the card's label and age derive from it. */
  since: z.string(),
  requests: z.number().int(),
  errors: z.number().int(),
  /** Requests that carried TTFT — the percentile denominator. */
  timedRequests: z.number().int(),
  ttftP50Ms: nullableNumber,
  ttftP95Ms: nullableNumber,
  decodeTpsPerStream: nullableNumber,
  decodeTpsTotal: nullableNumber,
  promptTokens: z.number(),
  completionTokens: z.number(),
  cachedTokens: z.number(),
});
export type UsageLiveResponse = z.infer<typeof usageLiveResponseSchema>;

export const usageRequestsResponseSchema = z.object({
  total: z.number().int(),
  rows: z.array(usageRequestRowSchema),
  /** IRI-074: pricing currency; null = unset (drawer shows no cost row). */
  costCurrency: currencySchema.nullable().default(null),
});

export type UsageRequestsResponse = z.infer<typeof usageRequestsResponseSchema>;

export const usageErrorGroupSchema = z.object({
  sig: z.string(),
  count: z.number().int(),
  firstSeenMs: z.number(),
  lastSeenMs: z.number(),
  sample: z.string(),
  models: z.array(z.string()),
  status: nullableInt,
  /** IRI-076: cost of the failed requests in this signature (read-time priced). */
  costMinor: z.number().int().nonnegative().default(0),
});

export const usageErrorsResponseSchema = z.object({
  range: usageRangeSchema,
  groups: z.array(usageErrorGroupSchema),
  /** IRI-076: total cost of failed requests in range + pricing currency. */
  errorsCostMinor: z.number().int().nonnegative().default(0),
  costCurrency: currencySchema.nullable().default(null),
});

export type UsageErrorsResponse = z.infer<typeof usageErrorsResponseSchema>;

export const usageModelRowSchema = z.object({
  model: z.string(),
  requests: z.number().int(),
  errors: z.number().int(),
  totalTokens: z.number(),
  ttftP50Ms: nullableNumber,
  ttftP95Ms: nullableNumber,
  decodeTps: nullableNumber,
  /** IRI-072: bucket-cost sum (minor units of `costCurrency` on the response). */
  costMinor: z.number().int().nonnegative().default(0),
});

export const usageModelSeriesPointSchema = z.object({
  t: z.string(),
  ttftP50Ms: nullableNumber,
  decodeTps: nullableNumber,
  completionTokens: z.number(),
});

export const usageModelsResponseSchema = z.object({
  range: usageRangeSchema,
  models: z.array(usageModelRowSchema),
  series: z.array(z.object({ model: z.string(), points: z.array(usageModelSeriesPointSchema) })),
  /** IRI-074: pricing currency; null = unset (UI shows a Configure pricing CTA). */
  costCurrency: currencySchema.nullable().default(null),
});

export type UsageModelsResponse = z.infer<typeof usageModelsResponseSchema>;

/** One client-identity group of the Agents view (raw-row aggregation, IR-55). */
export const usageAgentGroupSchema = z.object({
  project: z.string().nullable(),
  agentType: z.enum(["main", "subagent"]).nullable(),
  name: z.string().nullable(),
  /** sha256 fingerprint when an issued key matched; null otherwise. */
  keyHash: z.string().nullable(),
  /** Source addresses seen for this identity (fallback label when unnamed). */
  sourceAddrs: z.array(z.string()),
  requests: z.number().int(),
  errors: z.number().int(),
  promptTokens: z.number(),
  completionTokens: z.number(),
  totalTokens: z.number(),
  /** IRI-072: priced via the per-group (group × model) token sums. */
  costMinor: z.number().int().nonnegative().default(0),
  lastSeenMs: z.number(),
});

export type UsageAgentGroup = z.infer<typeof usageAgentGroupSchema>;

export const usageAgentsResponseSchema = z.object({
  range: usageRangeSchema,
  groups: z.array(usageAgentGroupSchema),
  /** True when high cardinality exceeded the 200-group cap. */
  truncated: z.boolean().default(false),
  /** IRI-074: pricing currency; null = unset (UI shows the CTA). */
  costCurrency: currencySchema.nullable().default(null),
});

export type UsageAgentsResponse = z.infer<typeof usageAgentsResponseSchema>;

/** IRI-076: retry-waste groups — superseded attempts per client key. */
export const usageRetryGroupSchema = z.object({
  clientName: z.string().nullable(),
  clientProject: z.string().nullable(),
  clientAgentType: z.enum(["main", "subagent"]).nullable(),
  sourceAddr: z.string().nullable(),
  attempts: z.number().int().positive(),
  costMinor: z.number().int().nonnegative().default(0),
  lastSeenMs: z.number(),
});
export const usageRetriesResponseSchema = z.object({
  range: usageRangeSchema,
  groups: z.array(usageRetryGroupSchema),
  /** Total wasted cost (superseded attempts) in range. */
  retriesCostMinor: z.number().int().nonnegative().default(0),
  /** Pricing currency; null = unset (UI shows the CTA). */
  costCurrency: currencySchema.nullable().default(null),
});
export type UsageRetriesResponse = z.infer<typeof usageRetriesResponseSchema>;

/** One (tool × model) attribution row of the Tools view (IR-54). */
export const usageToolRowSchema = z.object({
  tool: z.string(),
  model: z.string().nullable(),
  calls: z.number().int(),
  errors: z.number().int(),
  argsChars: z.number().int(),
  resultChars: z.number().int(),
  /** Attributed shares (largest-remainder of the owning requests' totals). */
  promptTokens: z.number().int(),
  completionTokens: z.number().int(),
  /** IRI-072: priced from the row's own model at read time. */
  costMinor: z.number().int().nonnegative().default(0),
  lastSeenMs: z.number(),
});
export type UsageToolRow = z.infer<typeof usageToolRowSchema>;

export const usageToolSeriesPointSchema = z.object({ t: z.string(), tokens: z.number().int() });
export const usageToolsResponseSchema = z.object({
  range: usageRangeSchema,
  tools: z.array(usageToolRowSchema),
  /** Token series for the top tools (tokens = prompt + completion shares). */
  series: z.array(z.object({ tool: z.string(), points: z.array(usageToolSeriesPointSchema) })),
  /** IRI-074: pricing currency; null = unset (UI shows the CTA). */
  costCurrency: currencySchema.nullable().default(null),
});
export type UsageToolsResponse = z.infer<typeof usageToolsResponseSchema>;

/* ── Chats: session reconstruction (IR-53, reads IR-52 bodies) ───────────── */

/** One reconstructed conversation turn (from stored body parts). */
export const chatTurnSchema = z.object({
  requestId: z.string().uuid(),
  kind: z.enum(["message", "response", "error", "marker"]),
  role: z.string().nullable(),
  /** Text content (or the stored truncation prefix). */
  text: z.string().nullable(),
  /** base64 data URLs (byte-exact as sent). */
  imageUrls: z.array(z.string()),
  toolCalls: z.array(z.object({ id: z.string().nullable(), name: z.string(), arguments: z.string() })),
  toolResult: z.object({ callId: z.string(), error: z.boolean() }).nullable(),
  truncated: z.boolean().default(false),
  ts: z.number().int(),
  model: z.string().nullable(),
});
export type ChatTurn = z.infer<typeof chatTurnSchema>;

/** One chained session summary (list view). */
export const chatSessionSchema = z.object({
  /** First request of the session — the detail handle. */
  id: z.string().uuid(),
  startMs: z.number().int(),
  lastMs: z.number().int(),
  requests: z.number().int(),
  /** Message turns in the final request snapshot. */
  messages: z.number().int(),
  promptTokens: z.number().int().nullable(),
  totalTokens: z.number(),
  models: z.array(z.string()),
  clientName: z.string().nullable(),
  clientProject: z.string().nullable(),
  clientAgentType: z.enum(["main", "subagent"]).nullable(),
  sourceAddrs: z.array(z.string()),
  compacted: z.boolean(),
  truncated: z.boolean(),
  /** IRI-076: read-time priced cost of the session's requests (minor units). */
  costMinor: z.number().int().nonnegative().default(0),
});
export type ChatSession = z.infer<typeof chatSessionSchema>;

export const chatsResponseSchema = z.object({
  range: usageRangeSchema,
  sessions: z.array(chatSessionSchema),
  /** Requests captured WITHOUT stored bodies in range — hints retention off. */
  capturedWithoutBodies: z.number().int(),
  /** IRI-076: pricing currency; null = unset (UI shows the CTA). */
  costCurrency: currencySchema.nullable().default(null),
});
export type ChatsResponse = z.infer<typeof chatsResponseSchema>;

/** IRI-079: normalized span tree for the request drawer's Trace tab.
 *  Segments are ms offsets within the request; they sum to durationMs
 *  (± tolerance) and degrade to two segments (TTFT + decode) for engines
 *  without a timing breakdown. */
export const traceSpanSchema = z.object({
  name: z.string(),
  startMs: z.number().nonnegative(),
  endMs: z.number().nonnegative(),
  attrs: z.record(z.string(), z.union([z.string(), z.number()])).default({}),
});
export const usageTraceSchema = z.object({
  requestId: z.string().uuid(),
  nodeId: z.string().uuid(),
  model: z.string().nullable(),
  traceId: z.string().nullable(),
  durationMs: z.number().int().nonnegative(),
  /** IRI-079 p50 comparison: median duration of the same model's requests. */
  modelP50Ms: z.number().nullable().default(null),
  /** Terminal error text — the drawer highlights the failing request. */
  error: z.string().nullable().default(null),
  spans: z.array(traceSpanSchema),
});
export type UsageTrace = z.infer<typeof usageTraceSchema>;
export type TraceSpan = z.infer<typeof traceSpanSchema>;

export const chatDetailSchema = z.object({
  id: z.string().uuid(),
  startMs: z.number().int(),
  lastMs: z.number().int(),
  requests: z.number().int(),
  compacted: z.boolean(),
  truncated: z.boolean(),
  clientName: z.string().nullable(),
  clientProject: z.string().nullable(),
  clientAgentType: z.enum(["main", "subagent"]).nullable(),
  sourceAddrs: z.array(z.string()),
  models: z.array(z.string()),
  turns: z.array(chatTurnSchema),
});
export type ChatDetail = z.infer<typeof chatDetailSchema>;

/** One issued client identity (IR-55) — the key itself is never listed. */
export const clientIdentityInfoSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  project: z.string().nullable(),
  agentType: z.enum(["main", "subagent"]).nullable(),
  /** sha256 fingerprint of the issued key; null for header-only identities. */
  keyHash: z.string().nullable(),
  createdAtMs: z.number().int(),
});
export type ClientIdentityInfo = z.infer<typeof clientIdentityInfoSchema>;

export const usageClientsResponseSchema = z.object({ clients: z.array(clientIdentityInfoSchema) });
export type UsageClientsResponse = z.infer<typeof usageClientsResponseSchema>;

/** Creation response — carries the plaintext key exactly once. */
export const clientIdentityCreatedSchema = clientIdentityInfoSchema.extend({ key: z.string().min(1) });
export type ClientIdentityCreated = z.infer<typeof clientIdentityCreatedSchema>;

/** Common filters across the usage endpoints. */
export interface UsageFilters {
  range: UsageRange;
  nodeId?: string;
  model?: string;
  /** IR-55 client dimensions (raw-row filters; bucket models ignore them). */
  project?: string;
  agentType?: "main" | "subagent";
}
