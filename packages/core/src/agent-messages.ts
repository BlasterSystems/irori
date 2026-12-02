import { z } from "zod";
import { CACHE_USER_PATTERN } from "./node.js";
import { MODELCTL_PIN_RE } from "./modelctl-pin.js";
import { hardwareSnapshotSchema } from "./snapshot.js";
import { IPV4_RE, NET_IFACE_RE } from "./network-topology.js";
import { netLiveMsgSchema, netRatesMsgSchema } from "./network.js";
import { engineApiKeySchema, llmLiveMsgSchema, llmMsgSchema } from "./llm.js";
import { benchRunRequestMsgSchema, benchCancelRequestMsgSchema } from "./bench.js";
import { jobRequestMsgSchema, jobCancelMsgSchema, catalogRequestMsgSchema, setupAckMsgSchema, setupStartMsgSchema, setupAdoptMsgSchema, setupStopMsgSchema, setupStatusMsgSchema, setupLogAttachMsgSchema, setupValidateMsgSchema, clocksGetMsgSchema, clocksSetMsgSchema, nodeShutdownMsgSchema, nodeRebootMsgSchema, wolSetMsgSchema } from "./job-messages.js";
import { usageBatchAckMsgSchema } from "./usage.js";
import { logBatchAckMsgSchema } from "./logs.js";

/**
 * Agent → server messages. First frame on a connection MUST be hello;
 * the server replies hello-ok (or error and closes). Snapshots follow at
 * the cadence the server last sent via config-update (default 2000 ms).
 */
export const helloMsgSchema = z.object({
  type: z.literal("hello"),
  schemaVersion: z.number().int().nonnegative(),
  agentVersion: z.string().min(1),
  token: z.string().min(1),
  hostname: z.string().min(1),
  /** IR-131: job ids this agent process is (still) running, from its
   *  in-memory registry. Absent on pre-IR-131 agents — the hub must NOT
   *  settle running rows when the field is missing (a ws reconnect without
   *  a restart still has live jobs the old agent cannot report). */
  activeJobs: z.array(z.object({ jobId: z.string().uuid(), kind: z.string() })).optional(),
  /** ADR-0017: the agent isolates setups in systemd scope units, so an agent
   *  restart cannot kill a running engine. Absent = not capable (old
   *  agents) — the hub keeps the agent-update setup guard for them. */
  scopeIsolation: z.boolean().optional(),
  /** IRI-184: the agent passes `scriptStartArgs`/`scriptStopArgs` to setup
   *  scripts. Absent = not capable (old agents) — the hub refuses to start a
   *  setup with arguments there instead of running the script without them. */
  scriptArgs: z.boolean().optional(),
  /** IRI-189/191: the agent reports engine provenance on its LLM snapshots
   *  and handles `setup-adopt`. Absent = not capable: the hub refuses Adopt
   *  there and keeps the IRI-187 ownership rule. */
  provenance: z.boolean().optional(),
  /** IR-355: the agent handles `node-reboot`. Absent = not capable: the hub
   *  refuses a restart there (never a shutdown in its place). */
  reboot: z.boolean().optional(),
  /** IR-354: the agent handles `wol-set`. Absent = not capable (the UI
   *  disables Enable with an "update agent" hint). */
  wolSet: z.boolean().optional(),
  /** IR-360 (ADR-0030): the node has an ACPI wake timer the agent can arm
   *  before a shutdown (`node-shutdown.wakeInS`). Absent = no timed power-on. */
  timedWake: z.boolean().optional(),
  /** IR-260: sha256 hex of the agent's own bundle file (argv[1]). Absent on
   *  pre-IR-260 agents and when the bundle cannot be located — the hub then
   *  reports the node's bundle state as unknown. */
  bundleSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});

export const snapshotMsgSchema = z.object({
  type: z.literal("snapshot"),
  snapshot: hardwareSnapshotSchema,
});

export const agentPingMsgSchema = z.object({ type: z.literal("ping"), t: z.number() });

export const agentMsgSchema = z.discriminatedUnion("type", [
  helloMsgSchema,
  snapshotMsgSchema,
  agentPingMsgSchema,
  llmMsgSchema,
  // IR-326: capture-derived live figures (ephemeral, SSE-only downstream).
  llmLiveMsgSchema,
  setupAckMsgSchema,
  // IRI-164 (ADR-0021): live fabric rates, only while a net-live lease runs.
  netRatesMsgSchema,
]);

export type HelloMsg = z.infer<typeof helloMsgSchema>;
export type SnapshotMsg = z.infer<typeof snapshotMsgSchema>;
export type AgentMsg = z.infer<typeof agentMsgSchema>;

/** Server → agent messages. */
export const helloOkMsgSchema = z.object({
  type: z.literal("hello-ok"),
  nodeId: z.string().uuid(),
  cadenceMs: z.number().int().positive(),
  serverVersion: z.string().min(1),
});

export const configUpdateMsgSchema = z.object({
  type: z.literal("config-update"),
  cadenceMs: z.number().int().positive(),
  /** Per-node LLM ports to probe; empty = no probes. Role comes from the node record. */
  llmPorts: z
    .array(
      z.object({
        port: z.number().int().positive(),
        host: z.string().min(1).default("127.0.0.1"),
        /** IRI-185 (ADR-0026): bearer token for Irori's own calls to this
         *  port; absent = none. Agents that predate it drop the field. */
        apiKey: engineApiKeySchema.optional(),
      }),
    )
    .default([]),
  /** 0 = probes disabled; used for worker detection-only cadence override. */
  llmCadenceMs: z.number().int().nonnegative().default(0),
  /** Workers send detection-only probes (backend/model, no rate windows). */
  llmDetectOnly: z.boolean().default(false),
  /** NAS store root for model-ops nodes (M4); null otherwise. */
  nasRoot: z.string().nullable().default(null),
  /** IR-101: cache owner for transfers; null = the agent's own user (root). */
  cacheUser: z.string().regex(CACHE_USER_PATTERN).nullable().default(null),
  /**
   * IRI-019: global HF token (ADR-0009 addendum). string = set, null =
   * clear (agent falls back to its env), absent = no change (old server, or
   * a hub read failure — the key is omitted). Older agents strip the field;
   * the token never rides job params or job-output frames.
   */
  hfToken: z.string().min(1).nullish(),
  /**
   * IR-105: hub-pinned modelctl version agents converge to. string = use it
   * for install jobs and the version gate, null = clear (the agent's env pin
   * applies again), absent = no change. Older agents strip the field.
   */
  modelctlPin: z.string().regex(MODELCTL_PIN_RE).nullish(),
  /**
   * IRI-165 (ADR-0021): fabric latency prober interval in seconds; 0 =
   * disabled, absent = the agent default (10 s). Older agents strip it.
   */
  netProbeIntervalS: z.number().int().min(0).max(3600).optional(),
  /**
   * IRI-165: expected fabric peers from the hub's topology (the far end of
   * every lane), so idle links are probed before ARP learns them.
   */
  netPeers: z
    .array(z.object({ iface: z.string().regex(NET_IFACE_RE), ip: z.string().regex(IPV4_RE) }))
    .max(32)
    .optional(),
});

export const serverErrorMsgSchema = z.object({
  type: z.literal("error"),
  message: z.string(),
});

export const serverPongMsgSchema = z.object({ type: z.literal("pong"), t: z.number() });

export const serverMsgSchema = z.discriminatedUnion("type", [
  helloOkMsgSchema,
  configUpdateMsgSchema,
  serverErrorMsgSchema,
  serverPongMsgSchema,
  jobRequestMsgSchema,
  jobCancelMsgSchema,
  catalogRequestMsgSchema,
  benchRunRequestMsgSchema,
  benchCancelRequestMsgSchema,
  setupStartMsgSchema,
  setupAdoptMsgSchema,
  setupStopMsgSchema,
  setupStatusMsgSchema,
  setupLogAttachMsgSchema,
  setupValidateMsgSchema,
  usageBatchAckMsgSchema,
  logBatchAckMsgSchema,
  clocksGetMsgSchema,
  clocksSetMsgSchema,
  nodeShutdownMsgSchema,
  // IR-355: reboot (new frame type; old agents drop it).
  nodeRebootMsgSchema,
  // IR-354: enable Wake-on-LAN on the RJ45 port.
  wolSetMsgSchema,
  // IRI-164 (ADR-0021): start/stop the leased live-rate stream.
  netLiveMsgSchema,
]);

export type HelloOkMsg = z.infer<typeof helloOkMsgSchema>;
export type ConfigUpdateMsg = z.infer<typeof configUpdateMsgSchema>;
export type ServerMsg = z.infer<typeof serverMsgSchema>;
