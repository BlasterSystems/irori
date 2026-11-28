import { z } from "zod";

/**
 * Job kinds — each maps to modelctl verbs (ADR-0004). Destructive jobs run
 * dry-run first; the armed variant is a separate job the UI creates after
 * showing the plan.
 */
export const JOB_KINDS = [
  "modelctl-install",
  "download-queue",
  "download",
  "sync-local",
  "push",
  // ADR-0014: push dependency self-healing — destination rsync + hub-orchestrated
  // transfer keys (public material rides job output; private keys never leave
  // the node that generated them).
  "ensure-rsync",
  "transfer-key-ensure",
  "transfer-key-authorize",
  "transfer-hostkey-pin",
  "nas-delete",
  "nas-delete-apply",
  // IR-208: batch store delete — one agent job deletes several models (params
  // {names: string[]}); per-model plan → preflight → apply inside the agent.
  "nas-delete-batch",
  "delete-local",
  // Register an existing local HF cache entry after verifying it against the
  // store (modelctl 0.23 register-local) — no transfer (IR-104).
  "register-local",
  "doctor",
  "repair-active",
  "repair-active-apply",
  "staging-audit",
  "staging-tree-audit",
  "objects-audit",
  "cleanup-staging",
  "gc-objects",
  // IR-211: armed quarantine prune — per model NAME via modelctl
  // cleanup-quarantine (validates the repaired reference before deleting).
  "quarantine-prune",
  // IR-207: modelctl 0.24.0 prune-cleanup-quarantine — the .staging/
  // .cleanup-quarantine debris an interrupted cleanup-staging --apply leaves
  // behind. Dry-run unless params.confirm === "prune" (quarantine-prune rule).
  "prune-cleanup-quarantine",
  "catalog-refresh",
  "sync-cards",
  // Disk hygiene (M7, SPEC §11.6) — executed by the agent itself, not modelctl.
  "hygiene-audit",
  "hygiene-clean",
  "hygiene-prevent",
  // Per-node model inventory (IRI-028) — read-only, agent-side; the final
  // output line is the JSON report persisted into node_inventory.
  "models-inventory",
  // Agent self-update (IRI-012, ADR-0007) — the agent replaces its own bundle
  // and restarts; settlement is hello-driven, params carry `expectedVersion`.
  "agent-update",
  // Curated-recipe install (IRI-082) — the hub stages start/stop scripts
  // (sha256-verified) onto the node; settlement creates the setup draft.
  "recipe-install",
  // ADR-0021 (IRI-166): on-demand link tests — apt-install the test tools
  // (no params), a one-shot listener bound to a fabric address, and the
  // measuring client. The hub sequences them (network-tests.ts).
  "net-tool-ensure",
  "net-test-server",
  "net-test-client",
] as const;

export const recipeInstallParamsSchema = z.object({
  /** Staging dir on the node (under the agent's writable root). */
  dir: z.string().min(1).max(1024),
  files: z
    .array(
      z.object({
        rel: z.string().min(1).max(300),
        content: z.string().max(262_144),
        sha256: z.string().length(64),
      }),
    )
    .min(1)
    .max(8),
  /** Hub-side draft metadata (slug, port, model, name) echoed back at settlement. */
  meta: z.record(z.string(), z.unknown()).optional(),
});
export type RecipeInstallParams = z.infer<typeof recipeInstallParamsSchema>;

export const jobKindSchema = z.enum(JOB_KINDS);
export type JobKind = (typeof JOB_KINDS)[number];

/** IR-211: final JSON line of a staging-tree-audit job (agent → hub → web). */
export const stagingTreeRowSchema = z.object({
  path: z.string(),
  kind: z.enum(["staging", "active-quarantine", "cleanup-quarantine", "hidden"]),
  name: z.string().nullable(),
  bytes: z.number().nullable(),
  mtimeMs: z.number().nullable(),
});
export const stagingTreeReportSchema = z.object({
  kind: z.literal("staging-tree-audit"),
  trees: z.array(stagingTreeRowSchema),
  totals: z.object({ stagingBytes: z.number(), activeQuarantineBytes: z.number(), cleanupQuarantineBytes: z.number() }),
  freeBytes: z.number().nullable(),
  timedOut: z.boolean(),
});
export type StagingTreeReport = z.infer<typeof stagingTreeReportSchema>;

/** IR-211: final JSON line of a quarantine-prune job. */
export const quarantinePruneResultSchema = z.object({
  name: z.string(),
  status: z.string(),
  paths: z.array(z.string()),
  error: z.string().optional(),
});
export const quarantinePruneSummarySchema = z.object({
  kind: z.literal("quarantine-prune"),
  armed: z.boolean(),
  freedBytes: z.number().nullable(),
  results: z.array(quarantinePruneResultSchema),
});
export type QuarantinePruneSummary = z.infer<typeof quarantinePruneSummarySchema>;

/** IR-207: one debris tree of a prune-cleanup-quarantine job (modelctl 0.24.0). */
export const pruneCleanupQuarantineRowSchema = z.object({
  path: z.string(),
  status: z.enum(["removed", "would_remove", "failed"]),
  bytes: z.number().nullable(),
  error: z.string().optional(),
});
export const pruneCleanupQuarantineSummarySchema = z.object({
  kind: z.literal("prune-cleanup-quarantine"),
  applied: z.boolean(),
  freedBytes: z.number().nullable(),
  results: z.array(pruneCleanupQuarantineRowSchema),
});
export type PruneCleanupQuarantineSummary = z.infer<typeof pruneCleanupQuarantineSummarySchema>;

export const JOB_STATUSES = ["queued", "running", "succeeded", "failed", "canceled"] as const;
export const jobStatusSchema = z.enum(JOB_STATUSES);
export type JobStatus = (typeof JOB_STATUSES)[number];

/** IRI-179: parallel rsync streams of one push (modelctl `--jobs`). */
export const PUSH_STREAMS_DEFAULT = 8;
export const PUSH_STREAMS_MIN = 1;
export const PUSH_STREAMS_MAX = 16;

/**
 * IRI-179: the stream count a push runs with. Absent → the default; anything
 * that is not an integer in range → null (the hub refuses, never clamps).
 */
export function pushStreamsOf(value: unknown): number | null {
  if (value === undefined || value === null) return PUSH_STREAMS_DEFAULT;
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  return value >= PUSH_STREAMS_MIN && value <= PUSH_STREAMS_MAX ? value : null;
}

/** Job record as served by the API (never includes secrets). */
export const jobInfoSchema = z.object({
  id: z.string().uuid(),
  nodeId: z.string().uuid(),
  kind: jobKindSchema,
  status: jobStatusSchema,
  /** Structured parameters (paths, model names, flags — no credentials). */
  params: z.record(z.string(), z.unknown()).default({}),
  /** IR-131: parsed transfer progress (single-stream sync-local/push). */
  progress: z
    .object({
      bytes: z.number().nullable(),
      percent: z.number().nullable(),
      rateBytesPerSec: z.number().nullable(),
      etaSeconds: z.number().nullable(),
    })
    .nullish(),
  /** IR-131: cancel requested but unconfirmed — the row is still running. */
  cancelRequestedAt: z.string().datetime({ offset: true }).nullish(),
  exitCode: z.number().int().nullable(),
  createdAt: z.string().datetime({ offset: true }),
  startedAt: z.string().datetime({ offset: true }).nullable(),
  finishedAt: z.string().datetime({ offset: true }).nullable(),
  /**
   * IRI-178 (ADR-0014): set on a failed push the hub is repairing or has
   * repaired. `wiring` = the hub is fixing the preflight gap and will re-run
   * the push; `retried` = the push was re-run as `retryJobId`; `gave-up` =
   * the repair stopped (`reason`). Absent = not repaired, or the hub
   * restarted since (the state is in memory only).
   */
  remediation: z
    .object({
      state: z.enum(["wiring", "retried", "gave-up"]),
      retryJobId: z.string().uuid().nullish(),
      reason: z.string().nullish(),
    })
    .nullish(),
});

export type JobRemediation = NonNullable<z.infer<typeof jobInfoSchema>["remediation"]>;

export type JobInfo = z.infer<typeof jobInfoSchema>;
/** UI-facing alias — the job record as shown in the web app. */
export type JobView = JobInfo;

export const jobCreateSchema = z.object({
  kind: jobKindSchema,
  params: z.record(z.string(), z.unknown()).default({}),
});

export type JobCreateInput = z.infer<typeof jobCreateSchema>;
