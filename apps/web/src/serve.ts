import {
  customEnvNameError,
  customEnvValueError,
  MAX_SETUP_NODES,
  MAX_SCRIPT_ARGS,
  MAX_SCRIPT_ARG_LENGTH,
  MAX_ENGINE_API_KEY_LENGTH,
  modelIdMatches,
  pickPortEngineOwner,
  setupInfoSchema,
  setupTransferSchema,
  type SetupInfo,
  type SetupTransfer,
} from "@irori/core";
import type { NodeInfo } from "@irori/core";

/**
 * Serve page (M5): setups API clients + pure shaping helpers. Payloads are
 * parsed once at this boundary via the @irori/core contracts.
 */

export type { SetupInfo, SetupTransfer, TransferStage } from "@irori/core";
import type { SetupCreateInput as CoreSetupCreateInput } from "@irori/core";
export type { SetupCreateInput } from "@irori/core";
type SetupCreateInput = CoreSetupCreateInput;

async function getJson(url: string, signal?: AbortSignal): Promise<unknown> {
  const res = await fetch(url, { headers: { accept: "application/json" }, signal });
  if (!res.ok) throw new Error(`${url} failed: HTTP ${res.status}`);
  return res.json();
}

function parseSetup(raw: unknown): SetupInfo {
  const parsed = setupInfoSchema.safeParse(raw);
  if (!parsed.success) throw new Error("malformed setup payload");
  return parsed.data;
}

export async function fetchSetups(signal?: AbortSignal): Promise<SetupInfo[]> {
  const body = (await getJson("/api/v1/setups", signal)) as { setups?: unknown };
  if (typeof body !== "object" || body === null || !Array.isArray(body.setups)) {
    throw new Error("malformed setups payload");
  }
  return body.setups.map(parseSetup);
}

export interface SetupDetail {
  setup: SetupInfo;
  transfers: SetupTransfer[];
}

function parseSetupDetail(raw: unknown): SetupDetail {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("malformed setup payload");
  const o = raw as Record<string, unknown>;
  const setup = parseSetup(o.setup);
  const transfers = Array.isArray(o.transfers) ? o.transfers.map(parseTransfer) : [];
  return { setup, transfers };
}

function parseTransfer(raw: unknown): SetupTransfer {
  const parsed = setupTransferSchema.safeParse(raw);
  if (!parsed.success) throw new Error("malformed transfer payload");
  return parsed.data;
}

export async function fetchSetup(id: string, signal?: AbortSignal): Promise<SetupDetail> {
  return parseSetupDetail(await getJson(`/api/v1/setups/${encodeURIComponent(id)}`, signal));
}

export async function createSetup(input: SetupCreateInput, signal?: AbortSignal): Promise<SetupInfo> {
  const res = await fetch("/api/v1/setups", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
    signal,
  });
  const body: unknown = await res.json();
  if (!res.ok) throw new Error(errorMessage(body) ?? `create failed: HTTP ${res.status}`);
  return parseSetup((body as { setup: unknown }).setup);
}

export async function patchSetup(id: string, patch: Partial<SetupCreateInput>, signal?: AbortSignal): Promise<SetupInfo> {
  const res = await fetch(`/api/v1/setups/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(patch),
    signal,
  });
  const body: unknown = await res.json();
  if (!res.ok) throw new Error(errorMessage(body) ?? `patch failed: HTTP ${res.status}`);
  return parseSetup((body as { setup: unknown }).setup);
}

export async function deleteSetup(id: string): Promise<void> {
  const res = await fetch(`/api/v1/setups/${encodeURIComponent(id)}`, { method: "DELETE" });
  if (!res.ok && res.status !== 204) throw new Error(`remove failed: HTTP ${res.status}`);
}

export async function startSetup(id: string, signal?: AbortSignal): Promise<SetupInfo> {
  const res = await fetch(`/api/v1/setups/${encodeURIComponent(id)}/start`, { method: "POST", signal });
  const body: unknown = await res.json();
  if (!res.ok && res.status !== 202) throw new Error(errorMessage(body) ?? `start failed: HTTP ${res.status}`);
  return parseSetup((body as { setup: unknown }).setup);
}

/** IRI-191: take over the engine started outside Irori on the setup's port. */
export async function adoptSetup(id: string, signal?: AbortSignal): Promise<SetupInfo> {
  const res = await fetch(`/api/v1/setups/${encodeURIComponent(id)}/adopt`, { method: "POST", signal });
  const body: unknown = await res.json();
  if (!res.ok) throw new Error(errorMessage(body) ?? `adopt failed: HTTP ${res.status}`);
  return parseSetup((body as { setup: unknown }).setup);
}

export async function stopSetup(id: string, signal?: AbortSignal): Promise<SetupInfo> {
  const res = await fetch(`/api/v1/setups/${encodeURIComponent(id)}/stop`, { method: "POST", signal });
  const body: unknown = await res.json();
  if (!res.ok && res.status !== 202) throw new Error(errorMessage(body) ?? `stop failed: HTTP ${res.status}`);
  return parseSetup((body as { setup: unknown }).setup);
}

export async function validateScripts(
  nodeId: string,
  scripts: string[],
  signal?: AbortSignal,
): Promise<Array<{ script: string; ok: boolean; error: string | null }>> {
  const res = await fetch("/api/v1/setups/validate-scripts", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ nodeId, scripts }),
    signal,
  });
  const body: unknown = await res.json();
  if (!res.ok) throw new Error(errorMessage(body) ?? `validation failed: HTTP ${res.status}`);
  const o = body as { results?: unknown };
  if (!Array.isArray(o.results)) throw new Error("malformed validation payload");
  return o.results.map((r) => {
    if (typeof r !== "object" || r === null) throw new Error("malformed validation payload");
    const row = r as Record<string, unknown>;
    if (typeof row.script !== "string" || typeof row.ok !== "boolean") throw new Error("malformed validation payload");
    return { script: row.script, ok: row.ok, error: typeof row.error === "string" ? row.error : null };
  });
}

export async function createTransfer(
  setupId: string,
  targetNodeIds: string[],
  signal?: AbortSignal,
): Promise<SetupTransfer> {
  const res = await fetch(`/api/v1/setups/${encodeURIComponent(setupId)}/transfers`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ targetNodeIds }),
    signal,
  });
  const body: unknown = await res.json();
  if (!res.ok && res.status !== 202) throw new Error(errorMessage(body) ?? `transfer failed: HTTP ${res.status}`);
  return parseTransfer((body as { transfer: unknown }).transfer);
}

export async function cancelTransfer(transferId: string): Promise<void> {
  const res = await fetch(`/api/v1/setups/transfers/${encodeURIComponent(transferId)}/cancel`, { method: "POST" });
  if (!res.ok && res.status !== 202) throw new Error(`cancel failed: HTTP ${res.status}`);
}

function errorMessage(body: unknown): string | null {
  if (typeof body === "object" && body !== null && "error" in body && typeof (body as { error: unknown }).error === "string") {
    const { error, issues } = body as { error: string; issues?: unknown };
    // IR-370: a 400 carries the reasons in `issues`; "invalid request" alone
    // does not say what to fix.
    const reasons = (Array.isArray(issues) ? issues : [])
      .map((issue: unknown) => (typeof issue === "object" && issue !== null ? (issue as { message?: unknown }).message : null))
      .filter((message): message is string => typeof message === "string");
    return reasons.length > 0 ? `${error}: ${reasons.join(" · ")}` : error;
  }
  return null;
}

/* ── Setup page: custom variables and paging (IR-370) ────────────────────── */

/** One row of the Environment step. `key` is only Vue's list identity. */
export interface CustomEnvRow {
  key: number;
  name: string;
  value: string;
}

let nextEnvKey = 0;
export function customEnvRow(name = "", value = ""): CustomEnvRow {
  return { key: nextEnvKey++, name, value };
}

/** A row nobody has typed in: not an error, and not sent. */
const isBlankRow = (row: CustomEnvRow): boolean => row.name.trim() === "" && row.value === "";

/** Pure: each row's message (the hub's own wording), or null when usable. */
export function customEnvRowErrors(rows: readonly CustomEnvRow[]): Array<string | null> {
  const seen = new Set<string>();
  return rows.map((row) => {
    if (isBlankRow(row)) return null;
    const name = row.name.trim();
    const error = customEnvNameError(name) ?? (seen.has(name) ? `${name.slice(0, 32)}: set more than once` : customEnvValueError(name, row.value));
    seen.add(name);
    return error;
  });
}

/** Pure: rows → the payload map. Names are trimmed; values are sent as typed. */
export function customEnvPayload(rows: readonly CustomEnvRow[]): Record<string, string> {
  return Object.fromEntries(rows.filter((row) => !isBlankRow(row)).map((row) => [row.name.trim(), row.value]));
}

export interface PageView<T> {
  rows: T[];
  /** Zero-based page actually shown: a list that shrank clamps to its last. */
  page: number;
  pages: number;
  from: number;
  to: number;
  total: number;
}

/** Pure: one page of a list. The setup page pages long lists, never scrolls. */
export function pageOf<T>(list: readonly T[], page: number, size: number): PageView<T> {
  const pages = Math.max(1, Math.ceil(list.length / size));
  const shown = Math.min(Math.max(0, page), pages - 1);
  const rows = list.slice(shown * size, (shown + 1) * size);
  return { rows, page: shown, pages, from: rows.length === 0 ? 0 : shown * size + 1, to: shown * size + rows.length, total: list.length };
}

/* ── Engine log SSE ──────────────────────────────────────────────────────── */

export interface SetupLogLine {
  seq: number;
  line: string;
  ts: number;
}

/** Opens the per-setup log stream; returns a closer. */
export function openSetupLog(setupId: string, onLine: (line: SetupLogLine) => void, onError?: () => void): () => void {
  const es = new EventSource(`/api/v1/setups/${encodeURIComponent(setupId)}/log`);
  es.onmessage = (ev: MessageEvent<string>) => {
    try {
      const parsed = JSON.parse(ev.data) as { seq?: unknown; line?: unknown; ts?: unknown };
      if (typeof parsed.seq !== "number" || typeof parsed.line !== "string") return;
      onLine({ seq: parsed.seq, line: parsed.line, ts: typeof parsed.ts === "number" ? parsed.ts : 0 });
    } catch {
      // Ignore malformed frames; the stream self-heals.
    }
  };
  es.onerror = () => onError?.();
  return () => es.close();
}

/* ── Pure shaping helpers (cards, chips, stage lines) ────────────────────── */

/**
 * Pure: worker ids the server will accept (setups-service validateWorkers) —
 * deduped (first occurrence kept, order preserved), no head-self, no
 * NAS-kind, no unknown ids. A pre-validation setup row shipped with the NAS
 * listed twice plus duplicated DGX workers and became uneditable: the wizard
 * round-tripped the stored rows verbatim (IRI-041).
 */
export function sanitizeWorkerIds(workerIds: string[], headNodeId: string, nodes: NodeInfo[]): string[] {
  const acceptable = new Set(nodes.filter((n) => n.kind !== "nas" && n.id !== headNodeId).map((n) => n.id));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const nodeId of workerIds) {
    if (seen.has(nodeId) || !acceptable.has(nodeId)) continue;
    seen.add(nodeId);
    out.push(nodeId);
  }
  return out;
}

/**
 * IR-192: nodes worth polling for LLM probes. A NAS has no LLM surface (its
 * agent never probes ports, so GET /llm is a permanent 404) and an offline
 * agent cannot answer — polling either only fills the console. A setup head
 * the registry does not know yet (registry fetch failed) is still probed: a
 * setup head is a serving node by construction.
 */
export function probeableNodeIds(
  nodes: ReadonlyArray<Pick<NodeInfo, "id" | "kind" | "online">>,
  setups: ReadonlyArray<Pick<SetupInfo, "headNodeId">>,
): string[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const ids = new Set<string>();
  for (const n of nodes) if (n.kind !== "nas" && n.online) ids.add(n.id);
  for (const s of setups) {
    const n = byId.get(s.headNodeId);
    if (n === undefined || (n.kind !== "nas" && n.online)) ids.add(s.headNodeId);
  }
  return [...ids];
}

/**
 * IR-151: true when the head node's LLM probe currently reports the setup's
 * declared engine answering the declared port — the escape hatch for a falsely
 * stopped row (a daemonizing recipe keeps the engine outside the recorded
 * group; hub demotion was pgid-only). Drives the card Stop button: the row's
 * status must never hide the only control that kills a live engine.
 */
export function probeSeesEngine(
  setup: Pick<SetupInfo, "headNodeId" | "port" | "model">,
  headLlm: Map<string, { ports: Array<{ port: number; detected: boolean; model: string | null }> } | null>,
): boolean {
  const snap = headLlm.get(setup.headNodeId);
  if (snap === undefined || snap === null) return false;
  const port = snap.ports.find((p) => p.port === setup.port);
  return port !== undefined && port.detected && modelIdMatches(port.model, setup.model);
}

/**
 * IR-152: the card/drawer chip as one honest presentation unit. The old
 * mapping rendered `failed` identical to `stopped` (both bare halt chips) and
 * one word ("stopped") covered three realities — never started, stopped on
 * purpose, and an engine still answering the port. `foreign` now reads
 * "wrong engine". failed/wrong-engine/serving-while-stopped are warn; idle
 * states are muted; only live states carry the run dot.
 */
export interface SetupChipView {
  label: string;
  cls: string;
  dot: string;
}

export function setupChipView(
  setup: Pick<SetupInfo, "status" | "health" | "lastStartedAt" | "port">,
  opts: { probeSees: boolean },
): SetupChipView {
  switch (setup.status) {
    case "running":
      if (setup.health === "foreign") return { label: "wrong engine", cls: "chip--warn", dot: "dot--warn" };
      if (setup.health === "healthy") return { label: "healthy", cls: "chip--ok", dot: "dot--ok" };
      if (setup.health === "timeout") return { label: "failed", cls: "chip--warn", dot: "dot--warn" };
      return { label: "starting", cls: "chip--run", dot: "dot--run" };
    case "starting":
    case "stopping":
      return { label: setup.status, cls: "chip--run", dot: "dot--run" };
    case "failed":
      return { label: "failed", cls: "chip--warn", dot: "dot--warn" };
    case "stopped":
      if (opts.probeSees) return { label: `serving :${setup.port}`, cls: "chip--warn", dot: "dot--warn" };
      return setup.lastStartedAt === null
        ? { label: "never started", cls: "chip--muted", dot: "dot--halt" }
        : { label: "stopped", cls: "chip--muted", dot: "dot--halt" };
  }
}

/** IR-152: board order — live work first, then failures, idle last; name
 *  keeps it stable so a running setup cannot sit below three stopped ones. */
const STATUS_RANK: Record<string, number> = { running: 0, starting: 0, stopping: 0, failed: 1, stopped: 2 };

export function sortSetupsForBoard<T extends { status: string; name: string }>(setups: T[]): T[] {
  return [...setups].sort(
    (a, b) => (STATUS_RANK[a.status] ?? 3) - (STATUS_RANK[b.status] ?? 3) || a.name.localeCompare(b.name),
  );
}

/** IR-152: pagehead summary ("1 running · 3 stopped · 1 failed"). */
export function setupSummaryLine<T extends { status: string }>(setups: T[]): string {
  const live = setups.filter((s) => s.status === "running" || s.status === "starting" || s.status === "stopping").length;
  const failed = setups.filter((s) => s.status === "failed").length;
  return `${live} running · ${setups.length - live - failed} stopped · ${failed} failed`;
}

/**
 * IR-152: the engine-log empty state explains itself. "no output yet" said
 * nothing about why; each state now states what is expected. (The label is
 * honest since IR-147 wired setup-log frames into telemetry.)
 */
export function engineLogEmptyText(setup: Pick<SetupInfo, "status" | "lastError" | "lastStartedAt">): string {
  switch (setup.status) {
    case "running":
      return "waiting for engine output — the first line lands here";
    case "starting":
      return "starting — driver markers and engine output land here as they arrive";
    case "stopping":
      return "stopping — the final lines land here";
    case "failed":
      return setup.lastError ?? "the start failed before any output was captured";
    default:
      return setup.lastStartedAt === null
        ? "never started — Start streams its output here"
        : "not running — start it again to stream engine output here";
  }
}

/**
 * IR-152: pre-save script path rules (the wizard used to accept anything the
 * head's `test -x` would later reject — an owner burned three starts on
 * "~/developer/..." paths the agent resolves literally, never by the shell).
 * Null = usable; otherwise the actionable message.
 */
export function scriptPathError(path: string): string | null {
  if (path.startsWith("~")) return "the head resolves paths literally — expand ~ to the absolute path (e.g. /home/you/…)";
  if (!path.startsWith("/")) return "the head needs an absolute path (it must start with /)";
  if (path.length > 1024) return "script path too long — the head caps script paths at 1024 characters";
  return null;
}

/** IR-152: cluster cap hint under the worker picker (server caps at
 *  MAX_SETUP_NODES total, head included — the 8th click used to be silent). */
export function workerCapHint(workerCount: number, kind: "single" | "cluster"): string | null {
  if (kind !== "cluster" || workerCount < MAX_SETUP_NODES - 1) return null;
  return `cluster cap reached — ${MAX_SETUP_NODES} nodes total (head + ${MAX_SETUP_NODES - 1} workers)`;
}

export interface RunningEngineRow {
  key: string;
  nodeId: string;
  nodeName: string;
  port: number;
  backend: string;
  model: string | null;
  decodeTps: number | null;
  managedSetupId: string | null;
  managedName: string | null;
  /** IRI-189: who started it, as the node's agent reports (`unknown` from
   *  older agents). */
  origin: EngineOriginView;
  /** IRI-191: for an engine started outside Irori, the stopped setup on that
   *  head port that declares its model — the one Adopt would take it over. */
  adoptSetupId: string | null;
  adoptName: string | null;
}

export type EngineOriginView = "irori" | "external" | "unknown";

/** Probe fields provenance reads (absent on older payloads). */
type ProbePortProvenance = { origin?: EngineOriginView; originSetupId?: string | null };

/**
 * IR-152: the "Running now" section — every probe-detected engine on every
 * node, managed or not. Probe truth only (detected ports), so the section can
 * never lie; Serve's old stopped-cards-only view contradicted the Overview
 * hero for exactly the engines this lists.
 */
export function runningEnginesFromProbes(
  probes: Array<{ nodeId: string; ports: Array<{ port: number; detected: boolean; backend: string; model: string | null; decodeTps: number | null } & ProbePortProvenance> }>,
  nodes: Array<{ id: string; name: string }>,
  // IR-155: status/lastStartedAt are optional so callers that only know the
  // identity fields keep compiling; without them attribution falls back to the
  // first match, as before.
  setups: Array<{ id: string; name: string; headNodeId: string; port: number; status?: string; lastStartedAt?: string | null; model?: string }>,
): RunningEngineRow[] {
  const rows: RunningEngineRow[] = [];
  const seen = new Set<string>();
  for (const probe of probes) {
    for (const p of probe.ports) {
      if (!p.detected) continue;
      const key = `${probe.nodeId}:${p.port}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const node = nodes.find((n) => n.id === probe.nodeId);
      // IR-155: pre-guard fleets can hold several rows on one head port. The
      // probe cannot say which of them launched the engine, so name the owner by
      // the same rule the hub applies (a row that never started owns nothing;
      // among live rows, the most recent start) instead of the first row listed.
      const candidates = setups.filter((s) => s.headNodeId === probe.nodeId && s.port === p.port);
      // IRI-187: and the engine's model names its setup first — a hand-started
      // engine is never labelled with whichever setup ran on the port last.
      const managed = pickPortOwner(candidates, p.model, p);
      const origin = p.origin ?? "unknown";
      const adopt =
        origin === "external"
          ? candidates.find((c) => c.model !== undefined && (c.status === "stopped" || c.status === "failed") && modelIdMatches(p.model, c.model)) ?? null
          : null;
      rows.push({
        key,
        nodeId: probe.nodeId,
        nodeName: node?.name ?? probe.nodeId.slice(0, 8),
        port: p.port,
        backend: p.backend,
        model: p.model,
        decodeTps: p.decodeTps,
        managedSetupId: managed?.id ?? null,
        managedName: managed?.name ?? null,
        origin,
        adoptSetupId: adopt?.id ?? null,
        adoptName: adopt?.name ?? null,
      });
    }
  }
  return rows.sort(
    (a, b) =>
      (a.managedSetupId === null ? 1 : 0) - (b.managedSetupId === null ? 1 : 0) ||
      a.nodeName.localeCompare(b.nodeName) ||
      a.port - b.port,
  );
}

/**
 * IR-152: instant chips between polls — overlay the newest setup-state SSE
 * frame per setup on the REST rows (the 2.5 s poll stays the convergent
 * source of truth; events are newest-last in the feed ring). A frame older
 * than the row's own write never reverts it: the ring survives page mounts,
 * an empty ring (server restart) is a no-op.
 */
export function applySetupStates<
  T extends { id: string; status: SetupInfo["status"]; health: SetupInfo["health"]; lastError: string | null; updatedAt: string },
>(
  setups: T[],
  states: Array<{ setupId: string; status: SetupInfo["status"]; health: SetupInfo["health"]; lastError: string | null; serverTimeMs: number }>,
): T[] {
  if (states.length === 0) return setups;
  const last = new Map<string, (typeof states)[number]>();
  for (const e of states) last.set(e.setupId, e);
  return setups.map((s) => {
    const e = last.get(s.id);
    if (e === undefined || e.serverTimeMs <= Date.parse(s.updatedAt)) return s;
    return { ...s, status: e.status, health: e.health, lastError: e.lastError };
  });
}

/** Pure: one stage's progress line (mockup: "64% · 168 MB/s · ~4m left"). */
export function stageVal(stage: { status: string; progress: { percent: number | null; rateBytesPerSec: number | null; etaSeconds: number | null } | null; error: string | null }): string {
  switch (stage.status) {
    case "succeeded":
      return "done";
    case "failed":
      return stage.error ?? "failed";
    case "canceled":
      return "canceled";
    case "skipped":
      return "skipped";
    case "pending":
      return "waiting";
    case "queued":
      return "queued";
    default:
      break;
  }
  const p = stage.progress;
  if (p === null) return "transferring";
  const parts: string[] = [];
  if (p.percent !== null) parts.push(`${Math.round(p.percent)}%`);
  if (p.rateBytesPerSec !== null) parts.push(`${fmtRate(p.rateBytesPerSec)}`);
  if (p.etaSeconds !== null) parts.push(`~${fmtEta(p.etaSeconds)} left`);
  return parts.length > 0 ? parts.join(" · ") : "transferring";
}

/** Pure: bytes/s → human rate. */
export function fmtRate(rate: number): string {
  const units = ["B/s", "KB/s", "MB/s", "GB/s"];
  let value = rate;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/** Pure: seconds → "3m 12s" / "48s" / "1h 04m". */
export function fmtEta(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
  return `${Math.floor(seconds / 3600)}h ${String(Math.floor((seconds % 3600) / 60)).padStart(2, "0")}m`;
}

/** Pure: stage percent for the bar fill (null progress → 0). */
export function stagePercent(stage: { status: string; progress: { percent: number | null } | null }): number {
  if (stage.status === "succeeded") return 100;
  if (stage.progress === null || stage.progress.percent === null) return 0;
  return Math.max(0, Math.min(100, stage.progress.percent));
}

export interface SetupNodeLine {
  nodeId: string;
  label: string;
  cls: string;
  detail: string;
}

/**
 * Pure: per-node chip lines for a card (mockup: "spark1 · head · :8000 · ●
 * 142.3 tok/s"). The head shows probe state (decode rate when present);
 * workers show join state — worker engines are script-orchestrated
 * and only visible to Irori through the probe ports declared on them.
 *
 * IR-152 (P1): a stopped/failed setup renders IDLE chips. The old lines
 * derived purely from node online + probe and ignored setup.status, so a
 * stopped cluster showed green "JOINED" workers and a "no probe" head — live
 * vocabulary on a dead setup. `probeSees` (the IR-151 escape hatch) keeps the
 * head line honest on a falsely-stopped row that really is answering.
 */
export function setupNodeLines(
  setup: SetupInfo,
  nodes: NodeInfo[],
  latest?: { decodeTps?: number | null; probeSees?: boolean } | null,
): SetupNodeLine[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const lines: SetupNodeLine[] = [];
  const head = byId.get(setup.headNodeId);
  const headOnline = head?.online === true;
  const idle = setup.status === "stopped" || setup.status === "failed";
  const healthy = setup.status === "running" && setup.health === "healthy";
  const headLive = healthy || latest?.probeSees === true;
  const headDetail = headLive
    ? latest?.decodeTps != null
      ? `${latest.decodeTps.toFixed(1)} tok/s`
      : "serving"
    : idle
      ? headOnline
        ? "idle"
        : "offline"
      : headOnline
        ? "no probe"
        : "offline";
  lines.push({
    nodeId: setup.headNodeId,
    label: `${head?.name ?? setup.headNodeId.slice(0, 8)} · head · :${setup.port}`,
    cls: headLive ? "chip--ok" : idle ? "chip--muted" : setup.status === "failed" ? "chip--halt" : headOnline ? "chip--run" : "chip--halt",
    detail: headDetail,
  });
  for (const worker of setup.nodes) {
    const node = byId.get(worker.nodeId);
    const online = node?.online === true;
    if (idle) {
      lines.push({
        nodeId: worker.nodeId,
        label: `${node?.name ?? worker.nodeId.slice(0, 8)} · worker`,
        cls: "chip--muted",
        detail: online ? "idle" : "offline",
      });
      continue;
    }
    lines.push({
      nodeId: worker.nodeId,
      label: `${node?.name ?? worker.nodeId.slice(0, 8)} · worker`,
      cls: online ? "chip--ok" : "chip--halt",
      detail: online ? "joined" : "offline",
    });
  }
  return lines;
}

/** IR-339: the hub's note for an Irori-launched engine serving another model id. */
const MISMATCH_NOTE_RE = /^serving .+; this setup declares /;

/** Pure: setup summary line under a stopped card (mockup: "stopped 3d ago · …"). */
export function setupSubline(setup: SetupInfo): string {
  if (setup.status === "stopped") {
    const when = setup.lastStartedAt !== null ? ` · last start ${new Date(setup.lastStartedAt).toLocaleString()}` : "";
    return `stopped${when}`;
  }
  if (setup.status === "failed") return setup.lastError ?? "failed";
  if (setup.health === "foreign") {
    return `port ${setup.port} answers a different engine — another process took the port. Nothing was stopped.`;
  }
  if (setup.health === "timeout") return setup.lastError ?? "startup timeout";
  // IR-339: a healthy engine Irori launched for this setup that serves a
  // different model id carries the hub's note ("serving X; this setup
  // declares Y"). Only that note is shown: a healthy row can briefly hold an
  // older error until the next health tick (review F3).
  if (setup.status === "running" && setup.health === "healthy" && setup.lastError !== null && MISMATCH_NOTE_RE.test(setup.lastError)) {
    return setup.lastError;
  }
  return "";
}

/**
 * IRI-191: a stopped setup whose port answers an engine started outside
 * Irori that serves the setup's own model — the card says so and offers
 * Adopt. null otherwise.
 */
export function externalEngineFor(
  setup: Pick<SetupInfo, "headNodeId" | "port" | "model" | "status">,
  headLlm: Map<string, { ports: Array<{ port: number; detected: boolean; model: string | null } & ProbePortProvenance> } | null>,
): { model: string } | null {
  if (setup.status !== "stopped" && setup.status !== "failed") return null;
  const port = headLlm.get(setup.headNodeId)?.ports.find((p) => p.port === setup.port);
  if (port === undefined || !port.detected || port.origin !== "external" || !modelIdMatches(port.model, setup.model)) return null;
  return { model: port.model ?? setup.model };
}

/** A candidate row declaring an engine on a head port (subset of SetupInfo). */
type PortCandidate = { id: string; name: string; headNodeId: string; port: number; status?: string; lastStartedAt?: string | null; model?: string };

/**
 * IRI-187: which row a probe-detected engine on a head port belongs to — the
 * hub's rule (`pickPortEngineOwner`): the row declaring the engine's model,
 * else (model unreadable) the most recent start. A known model that no row
 * declares belongs to none: the engine is listed as unmanaged. Legacy callers
 * that pass identity fields only (no start evidence) name the first candidate,
 * as before.
 */
function pickPortOwner(
  candidates: readonly PortCandidate[],
  probeModel: string | null,
  provenance: ProbePortProvenance = {},
): PortCandidate | null {
  if (candidates.length === 0) return null;
  // IRI-191: the agent's word on who launched it comes first.
  // An engine Irori launched for a setup no longer on this port is still not
  // anyone else's to claim by model id (matches the hub).
  if (provenance.origin === "irori") return candidates.find((c) => c.id === provenance.originSetupId) ?? null;
  if (provenance.origin === "external") return null;
  const evidence = candidates.some((c) => c.lastStartedAt !== undefined || c.model !== undefined);
  if (!evidence) return candidates[0]!;
  return pickPortEngineOwner(probeModel, candidates, (c) => ({
    model: c.model,
    lastStartedAtMs: c.lastStartedAt == null ? null : Date.parse(c.lastStartedAt),
    live: c.status !== undefined && isLiveSetup(c),
  }));
}

/**
 * IRI-051: composes a script path from an optional recipe folder and a script
 * name. An absolute or `~` name is used VERBATIM with the folder ignored —
 * pasting a full path into the name field is always safe; an empty folder
 * yields the name as-is; a trailing slash on the folder never produces double
 * slashes.
 *
 * IRI-184: a relative name with a sub-path (`engine/server/service.sh`) joins
 * the folder too. It used to be passed through verbatim, which could only
 * ever fail the absolute-path rule.
 */
export function composeScriptPath(folder: string, name: string): string {
  const n = name.trim();
  const f = folder.trim().replace(/\/+$/, "");
  if (n === "") return "";
  if (n.startsWith("/") || n.startsWith("~")) return n;
  if (f === "") return n;
  return `${f}/${n.replace(/^(\.\/)+/, "")}`;
}

export interface ParsedCommand {
  /** First word: the script name or path (not yet joined to the folder). */
  script: string;
  /** Remaining words, in order — sent to the script as separate arguments. */
  args: string[];
  /** Null = usable; otherwise the actionable message. */
  error: string | null;
}

/**
 * IRI-184: splits a wizard command field (`engine/server/service.sh start`)
 * into the script and its arguments. Words split on whitespace; single or
 * double quotes keep whitespace inside one word and are removed. Nothing else
 * is special — no escapes, no `$VAR`, no globbing — because the head runs the
 * script directly, without a shell, and the review step shows exactly the
 * words that will be passed.
 */
export function parseCommand(text: string): ParsedCommand {
  const words: string[] = [];
  let word = "";
  let inWord = false;
  let quote: '"' | "'" | null = null;
  for (const ch of text) {
    if (quote !== null) {
      if (ch === quote) quote = null;
      else word += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      inWord = true;
    } else if (/\s/.test(ch)) {
      if (inWord) words.push(word);
      word = "";
      inWord = false;
    } else {
      word += ch;
      inWord = true;
    }
  }
  if (inWord) words.push(word);
  const [script = "", ...args] = words;
  const fail = (error: string): ParsedCommand => ({ script, args, error });
  if (quote !== null) return fail(`unclosed ${quote} quote — close it, or remove it`);
  if (words.length > 0 && script === "") return fail("the command must start with the script, not an empty quoted word");
  if (args.some((arg) => arg === "")) return fail("an empty quoted argument cannot be passed — remove it");
  if (args.length > MAX_SCRIPT_ARGS) return fail(`too many arguments — the head accepts up to ${MAX_SCRIPT_ARGS}`);
  if (args.some((arg) => arg.length > MAX_SCRIPT_ARG_LENGTH)) {
    return fail(`argument too long — each is capped at ${MAX_SCRIPT_ARG_LENGTH} characters`);
  }
  if (args.some((arg) => /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(arg))) return fail("arguments cannot contain control characters");
  return { script, args, error: null };
}

/** One word as parseCommand reads it back: bare when it has nothing special,
 *  otherwise quoted with whichever quote the word does not contain. A word
 *  holding both kinds cannot round-trip and is split across quote styles. */
function quoteWord(word: string): string {
  if (word !== "" && !/[\s"']/.test(word)) return word;
  if (!word.includes('"')) return `"${word}"`;
  if (!word.includes("'")) return `'${word}'`;
  return word
    .split('"')
    .map((part) => (part === "" ? "" : `"${part}"`))
    .join(`'"'`);
}

/** IRI-184: the command field text for a stored script + arguments — the
 *  inverse of parseCommand, used to prefill the wizard on edit/duplicate. */
export function formatCommand(script: string, args: readonly string[] = []): string {
  if (script.trim() === "") return "";
  return [script, ...args].map(quoteWord).join(" ");
}

export interface RecipeSplit {
  folder: string;
  startName: string;
  stopName: string;
}

/** A live setup row can still own the engine answering its head port. */
const LIVE_SETUP_STATUS: Record<string, true> = { starting: true, running: true, stopping: true };
const isLiveSetup = (s: { status?: string | null }): boolean => LIVE_SETUP_STATUS[s.status ?? ""] === true;

type PortRow = Pick<SetupInfo, "id" | "name" | "headNodeId" | "port" | "status" | "lastStartedAt">;

/**
 * IR-155: the sibling that outranks `setup` for its head port, mirroring the
 * server's rule in `setups-service.ts` — a row that never started owns nothing,
 * and the row started most recently owns the port whatever its current status
 * (a stopped owner still owns it while its engine winds down, IR-191). The node
 * probe can only say that AN engine answers the port, so without this a second
 * row sharing the port reads "serving :PORT" beside the real one and offers a
 * Stop whose script pair can kill the sibling's engine.
 */
export function portRival(setup: PortRow, setups: readonly PortRow[]): PortRow | null {
  const others = setups.filter(
    (s) => s.id !== setup.id && s.headNodeId === setup.headNodeId && s.port === setup.port,
  );
  if (others.length === 0) return null;
  if (setup.lastStartedAt === null) return others.find((o) => o.lastStartedAt !== null) ?? null;
  const mine = Date.parse(setup.lastStartedAt);
  return others.find((o) => o.lastStartedAt !== null && Date.parse(o.lastStartedAt) > mine) ?? null;
}

/**
 * True when this row may claim the engine answering its head port. IRI-187:
 * given the probe's model, ownership follows it (the hub's rule); without it
 * the IR-155 start-order rule applies.
 */
export function ownsProbePort(
  setup: PortRow & { model?: string },
  setups: readonly (PortRow & { model?: string })[],
  probeModel?: string | null,
  provenance: ProbePortProvenance = {},
): boolean {
  // IRI-191: the agent's word on who launched it comes first.
  if (provenance.origin === "irori") return provenance.originSetupId === setup.id;
  if (provenance.origin === "external") return false;
  if (probeModel === undefined) return portRival(setup, setups) === null;
  const onPort = setups.filter((s) => s.headNodeId === setup.headNodeId && s.port === setup.port);
  if (!onPort.some((s) => s.id === setup.id)) onPort.push(setup);
  const owner = pickPortEngineOwner(probeModel, onPort, (s) => ({
    model: s.model,
    lastStartedAtMs: s.lastStartedAt === null ? null : Date.parse(s.lastStartedAt),
    live: isLiveSetup(s),
  }));
  return owner?.id === setup.id;
}

/**
 * IR-155 / IRI-186: one head port hosts one engine at a time, but several
 * setups may describe it (alternative configs). Saving is never blocked; the
 * wizard notes that the port is in use, and the hub refuses only the START
 * while a sibling serves it. An engine that answers the port with no setup
 * owning it is NOT a clash: adopting an unmanaged engine is intended.
 */
export function portClashMessage(
  setups: readonly PortRow[],
  draft: { editId: string | null; headNodeId: string; port: number },
  nodeName: (nodeId: string) => string,
): string | null {
  if (draft.headNodeId === "" || !Number.isInteger(draft.port) || draft.port <= 0) return null;
  const rival = setups.find(
    (s) => s.id !== draft.editId && s.headNodeId === draft.headNodeId && s.port === draft.port && isLiveSetup(s),
  );
  if (rival === undefined) return null;
  return `port ${draft.port} on ${nodeName(rival.headNodeId)} is in use by “${rival.name}” — you can save; starting this setup needs that one stopped first`;
}

/**
 * IRI-051: splits stored start/stop paths into recipe-folder + name fields for
 * the wizard prefill. Shared dirname → folder + basenames (round-trips through
 * composeScriptPath); differing dirnames (or paths without a folder) → empty
 * folder and the full paths as names, which compose passes through verbatim.
 */
export function splitRecipePaths(start: string, stop: string): RecipeSplit {
  const s = start.trim();
  const t = stop.trim();
  const dirOf = (p: string): string => {
    const i = p.lastIndexOf("/");
    return i <= 0 ? "" : p.slice(0, i);
  };
  const baseOf = (p: string): string => {
    const i = p.lastIndexOf("/");
    return i <= 0 ? p : p.slice(i + 1);
  };
  if (s === "" && t === "") return { folder: "", startName: "", stopName: "" };
  if (s === "" || t === "") {
    const only = s !== "" ? s : t;
    return { folder: dirOf(only), startName: s === "" ? t : s, stopName: s === "" ? s : t };
  }
  const ds = dirOf(s);
  const dt = dirOf(t);
  if (ds === dt) return { folder: ds, startName: baseOf(s), stopName: baseOf(t) };
  return { folder: "", startName: s, stopName: t };
}

/**
 * IRI-185: the wizard's bearer-token field. `typed` is what the operator
 * entered now; `stored` says the setup being edited already holds a token
 * (which the browser never receives); `clear` is the "remove it" tick.
 */
export interface ApiKeyDraft {
  typed: string;
  stored: boolean;
  clear: boolean;
}

/** Null = usable (or empty); otherwise the actionable message. Mirrors core's
 *  engineApiKeySchema so the field explains itself before the server refuses. */
export function apiKeyError(typed: string): string | null {
  const token = typed.trim();
  if (token === "") return null;
  if (/^bearer\s/i.test(token)) return "enter the token only — Irori adds the “Bearer ” prefix itself";
  if (!/^[\x21-\x7e]+$/.test(token)) return "the token may only contain visible ASCII characters, without spaces";
  if (token.length > MAX_ENGINE_API_KEY_LENGTH) return `token too long — capped at ${MAX_ENGINE_API_KEY_LENGTH} characters`;
  return null;
}

/**
 * The `apiKey` part of a create/patch payload: a typed token wins; otherwise
 * the tick clears a stored one; otherwise the key is left out, which keeps
 * whatever the setup has (and creates a new setup with none).
 */
export function apiKeyPayload(draft: ApiKeyDraft): { apiKey?: string | null } {
  const token = draft.typed.trim();
  if (token !== "") return { apiKey: token };
  if (draft.stored && draft.clear) return { apiKey: null };
  return {};
}

/** What the review step says will happen to the token. */
export function apiKeyReviewText(draft: ApiKeyDraft): string {
  const typed = draft.typed.trim() !== "";
  if (draft.stored) return typed ? "will be replaced" : draft.clear ? "will be removed" : "stored — unchanged";
  return typed ? "set — sent on Irori’s health probe and benchmarks" : "none";
}
