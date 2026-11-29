/**
 * IRI-189/190: which process listens on a probed port, did Irori start it,
 * and — when the engine's API will not say — which model it serves.
 *
 * Everything here reads procfs only (the agent runs as root, ADR-0003, so it
 * can see every process). Nothing read from a process's command line or
 * environment leaves this module except a normalized model id: command lines
 * carry secrets (`--api-key …`).
 */
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { isLoopbackHost, type EngineListener, type EngineOrigin, type LlmPortSnapshot } from "@irori/core";

/** The procfs surface, injectable so tests run on fixture trees. */
export interface ProcFs {
  readFile(path: string): string | null;
  readdir(path: string): string[];
  readlink(path: string): string | null;
}

export const realProcFs: ProcFs = {
  readFile(path) {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return null;
    }
  },
  readdir(path) {
    try {
      return readdirSync(path);
    } catch {
      return [];
    }
  },
  readlink(path) {
    try {
      return readlinkSync(path);
    } catch {
      return null;
    }
  },
};

const TCP_LISTEN = "0A";

/**
 * Port → LISTEN socket inode, from /proc/net/tcp and /proc/net/tcp6. A port
 * bound on both stacks by one process reports the first inode seen (IPv4).
 */
export function listenInodes(fs: ProcFs, root = "/proc"): Map<number, number> {
  const out = new Map<number, number>();
  for (const file of ["net/tcp", "net/tcp6"]) {
    const text = fs.readFile(`${root}/${file}`);
    if (text === null) continue;
    for (const line of text.split("\n").slice(1)) {
      const cols = line.trim().split(/\s+/);
      // sl local_address rem_address st tx:rx tr:tm retrnsmt uid timeout inode
      if (cols.length < 10 || cols[3] !== TCP_LISTEN) continue;
      const local = cols[1]!;
      const port = Number.parseInt(local.slice(local.lastIndexOf(":") + 1), 16);
      const inode = Number.parseInt(cols[9]!, 10);
      if (!Number.isInteger(port) || port <= 0 || !Number.isInteger(inode) || inode <= 0) continue;
      if (!out.has(port)) out.set(port, inode);
    }
  }
  return out;
}

/** The lowest pid holding `socket:[inode]` open (pre-fork workers share the
 *  socket; the lowest pid is the parent that bound it). */
export function pidForInode(fs: ProcFs, inode: number, root = "/proc"): number | null {
  const target = `socket:[${inode}]`;
  let best: number | null = null;
  for (const entry of fs.readdir(root)) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (best !== null && pid >= best) continue;
    for (const fd of fs.readdir(`${root}/${entry}/fd`)) {
      if (fs.readlink(`${root}/${entry}/fd/${fd}`) === target) {
        best = pid;
        break;
      }
    }
  }
  return best;
}

/** Field 22 of /proc/<pid>/stat (start time in clock ticks since boot). The
 *  comm field may hold spaces and parentheses, so split after the last ')'. */
export function processStartTime(fs: ProcFs, pid: number, root = "/proc"): number | null {
  const stat = fs.readFile(`${root}/${pid}/stat`);
  if (stat === null) return null;
  const rest = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/);
  // rest[0] is field 3 (state), so field 22 is rest[19].
  const value = Number.parseInt(rest[19] ?? "", 10);
  return Number.isInteger(value) && value >= 0 ? value : null;
}

const SCOPE_RE = /(irori-setup-[0-9a-f]+-[0-9a-f]+)\.scope/;
const DOCKER_RE = /docker[-/]([0-9a-f]{12,64})(?:\.scope)?/;

/** The process's systemd scope (`irori-setup-…`) and Docker container id. */
export function processCgroup(fs: ProcFs, pid: number, root = "/proc"): { scope: string | null; container: string | null } {
  const text = fs.readFile(`${root}/${pid}/cgroup`) ?? "";
  return {
    scope: SCOPE_RE.exec(text)?.[1] ?? null,
    container: DOCKER_RE.exec(text)?.[1] ?? null,
  };
}

/** The process's argv. Stays inside this module's callers — never shipped. */
export function processArgv(fs: ProcFs, pid: number, root = "/proc"): string[] {
  const raw = fs.readFile(`${root}/${pid}/cmdline`);
  if (raw === null || raw.length === 0) return [];
  return raw.split("\0").filter((a) => a.length > 0);
}

/** A resolved listener plus when this agent first saw that socket. */
export interface ResolvedListener {
  listener: EngineListener;
  /** Epoch ms when this inode was first observed on the port. */
  firstSeenMs: number;
}

/**
 * Port → listener, cached per socket inode: /proc/net/tcp is read once per
 * pass (cheap), and the costly /proc/<pid>/fd scan runs only when a port's
 * inode changes — i.e. when a new listener binds it.
 */
export class ListenerResolver {
  private inodes = new Map<number, number>();
  private readonly cache = new Map<number, ResolvedListener>();
  private readonly seenInode = new Map<number, { inode: number; firstSeenMs: number }>();

  constructor(
    private readonly fs: ProcFs = realProcFs,
    private readonly root = "/proc",
    private readonly now: () => number = Date.now,
  ) {}

  /** Re-reads the LISTEN table; call once per probe pass. */
  refresh(): void {
    this.inodes = listenInodes(this.fs, this.root);
  }

  resolve(port: number): ResolvedListener | null {
    const inode = this.inodes.get(port);
    if (inode === undefined) {
      this.cache.delete(port);
      this.seenInode.delete(port);
      return null;
    }
    let seen = this.seenInode.get(port);
    if (seen === undefined || seen.inode !== inode) {
      seen = { inode, firstSeenMs: this.now() };
      this.seenInode.set(port, seen);
      this.cache.delete(port);
    }
    const hit = this.cache.get(port);
    if (hit !== undefined) return hit;
    // Not resolved yet for this inode (or the fd scan found nobody last pass).
    const pid = pidForInode(this.fs, inode, this.root);
    const startTime = pid === null ? null : processStartTime(this.fs, pid, this.root);
    if (pid === null || startTime === null) return null;
    const resolved = { listener: { pid, startTime, inode, ...processCgroup(this.fs, pid, this.root) }, firstSeenMs: seen.firstSeenMs };
    this.cache.set(port, resolved);
    return resolved;
  }

  /** The argv of a port's listener (for model extraction only). */
  argvOf(listener: EngineListener): string[] {
    return processArgv(this.fs, listener.pid, this.root);
  }
}

/** What provenance needs from one driver record. */
export interface ProvenanceRecord {
  setupId: string;
  /** The setup's serving port, as the hub sent it at start (IRI-189). */
  servePort: number | null;
  /** M8 capture proxy port the agent itself binds for this setup. */
  proxyPort: number | null;
  /** The loopback port the engine binds behind the capture proxy. */
  enginePort: number | null;
  scopeUnit: string | null;
  startedAt: number;
  /** The listener recorded when this start came up; null until then. */
  listener: EngineListener | null;
}

/** A start "comes up" within this window; a listener first seen later is not
 *  taken as this start's engine (e.g. a failed start, then a hand start). */
export const RECORD_WINDOW_MS = 30 * 60_000;
/** Clock slack between the start record and the first sighting. */
const FIRST_SEEN_SLACK_MS = 5_000;

export interface OriginVerdict {
  origin: EngineOrigin;
  setupId: string | null;
  /** Set when this listener should be recorded as `setupId`'s engine. */
  recordFor: string | null;
}

const sameProcess = (a: EngineListener, b: EngineListener): boolean => a.pid === b.pid && a.startTime === b.startTime;

/**
 * IRI-189: did Irori start the engine listening on `port`?
 *  1. In a setup's scope unit → that setup (proof).
 *  2. The agent's own process on a setup's capture-proxy port → that setup.
 *  3. The exact process recorded when a setup's start came up → that setup
 *     (daemonized and Docker recipes run outside the scope).
 *  4. A record for this port with nothing recorded yet, whose start is recent
 *     and predates the listener's first sighting → that setup; record it.
 *  Anything else is external. Without a resolved listener: unknown.
 */
export function decideOrigin(
  port: number,
  resolved: ResolvedListener | null,
  records: readonly ProvenanceRecord[],
  ownPid: number,
  now: number,
): OriginVerdict {
  if (resolved === null) return { origin: "unknown", setupId: null, recordFor: null };
  const { listener, firstSeenMs } = resolved;
  const newestFirst = [...records].sort((a, b) => b.startedAt - a.startedAt);

  if (listener.scope !== null) {
    const inScope = newestFirst.find((r) => r.scopeUnit === listener.scope);
    if (inScope !== undefined) return { origin: "irori", setupId: inScope.setupId, recordFor: null };
  }
  if (listener.pid === ownPid) {
    const proxied = newestFirst.find((r) => r.proxyPort === port);
    return proxied !== undefined
      ? { origin: "irori", setupId: proxied.setupId, recordFor: null }
      : { origin: "unknown", setupId: null, recordFor: null };
  }
  const forPort = newestFirst.filter((r) => r.servePort === port || r.enginePort === port);
  const recorded = forPort.find((r) => r.listener !== null && sameProcess(r.listener, listener));
  if (recorded !== undefined) return { origin: "irori", setupId: recorded.setupId, recordFor: null };
  const fresh = forPort.find(
    (r) =>
      r.listener === null &&
      now - r.startedAt <= RECORD_WINDOW_MS &&
      firstSeenMs >= r.startedAt - FIRST_SEEN_SLACK_MS,
  );
  if (fresh !== undefined) return { origin: "irori", setupId: fresh.setupId, recordFor: fresh.setupId };
  return { origin: "external", setupId: null, recordFor: null };
}

/** Flags whose value names the served model, best first. */
const MODEL_FLAGS = ["--served-model-name", "--alias", "--model-path", "--model", "-m"] as const;

/** The value of `flag` in argv (`--flag value` or `--flag=value`). */
function flagValue(argv: readonly string[], flag: string): string | null {
  // `python -m vllm.entrypoints…`: the interpreter's own -m names a module.
  const pythonModuleAt = /(^|\/)python[\d.]*$/.test(argv[0] ?? "") && argv[1] === "-m" ? 1 : -1;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (i === pythonModuleAt) continue;
    if (arg === flag) {
      const next = argv[i + 1];
      return next !== undefined && !next.startsWith("-") ? next : null;
    }
    if (flag.startsWith("--") && arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1) || null;
  }
  return null;
}

/**
 * IRI-190: the model an engine serves, read from its argv — only when the
 * engine's API does not say (a 401 behind a token). Returns a model id and
 * nothing else from the command line.
 */
export function modelFromArgv(argv: readonly string[]): string | null {
  for (const flag of MODEL_FLAGS) {
    const value = flagValue(argv, flag);
    if (value !== null) return cleanModelValue(value);
  }
  // `vllm serve <model> …` — the positional model after `serve`.
  const serve = argv.indexOf("serve");
  if (serve >= 0 && argv.slice(0, serve).some((a) => /(^|\/)vllm$/.test(a) || a.endsWith("vllm/entrypoints/cli/main.py"))) {
    const next = argv[serve + 1];
    if (next !== undefined && !next.startsWith("-")) return cleanModelValue(next);
  }
  return null;
}

/** HF cache paths → `org/name`; other filesystem paths → their last segment. */
/** A model id longer than this is not a model id (argv is process-controlled). */
const MAX_MODEL_ID = 256;

function cleanModelValue(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (trimmed.length === 0 || trimmed.length > 4096) return null;
  const id = cleanModelPath(trimmed);
  return id !== null && id.length <= MAX_MODEL_ID && !/[\u0000-\u001f]/.test(id) ? id : null;
}

function cleanModelPath(trimmed: string): string | null {
  const marker = trimmed.lastIndexOf("models--");
  if (marker >= 0) {
    const seg = trimmed.slice(marker + "models--".length);
    const end = seg.indexOf("/");
    const orgName = end >= 0 ? seg.slice(0, end) : seg;
    const sep = orgName.indexOf("--");
    return sep > 0 ? `${orgName.slice(0, sep)}/${orgName.slice(sep + 2)}` : orgName || null;
  }
  if (trimmed.startsWith("/") || trimmed.startsWith("~") || trimmed.startsWith("./")) {
    const last = trimmed.split("/").pop() ?? "";
    return last.length > 0 ? last : null;
  }
  return trimmed;
}

/** The driver surface provenance reads and writes. */
export interface ProvenanceDriver {
  provenanceRecords(): ProvenanceRecord[];
  recordListener(setupId: string, listener: EngineListener): void;
}

/**
 * IRI-189/190: one probed port's snapshot with its provenance — and, when the
 * engine's API gave no model (a 401 behind a token), the model read from the
 * listener's argv. Remote probe targets get no procfs truth: unknown.
 */
export function withProvenance(
  snap: LlmPortSnapshot,
  resolver: ListenerResolver,
  driver: ProvenanceDriver,
  ownPid: number,
  now: number,
): LlmPortSnapshot {
  if (!isLoopbackHost(snap.host)) return { ...snap, listener: null, origin: "unknown", originSetupId: null };
  const resolved = resolver.resolve(snap.port);
  const records = driver.provenanceRecords();
  const verdict = decideOrigin(snap.port, resolved, records, ownPid, now);
  // A start "comes up" when its engine answers the probe, not merely binds.
  if (verdict.recordFor !== null && resolved !== null && snap.detected) {
    driver.recordListener(verdict.recordFor, resolved.listener);
  }
  let model = snap.model;
  if (snap.detected && model === null && resolved !== null) {
    // Behind the agent's own capture proxy the engine is on the record's
    // loopback engine port; read that listener's argv instead.
    let engine: ResolvedListener | null = resolved;
    if (resolved.listener.pid === ownPid) {
      const proxied = records.find((r) => r.proxyPort === snap.port && r.enginePort !== null);
      engine = proxied === undefined ? null : resolver.resolve(proxied.enginePort!);
    }
    if (engine !== null && engine.listener.pid !== ownPid) model = modelFromArgv(resolver.argvOf(engine.listener));
  }
  return {
    ...snap,
    model,
    listener: resolved?.listener ?? null,
    origin: verdict.origin,
    originSetupId: verdict.setupId,
  };
}
