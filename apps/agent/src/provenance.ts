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

/** True for a /proc/net/tcp{,6} local address the probe (127.0.0.1) reaches:
 *  loopback or the wildcard, IPv4, IPv6 or IPv4-mapped. */
function reachesLoopback(hex: string): boolean {
  if (hex.length === 8) return hex === "00000000" || hex.endsWith("7F");
  if (hex.length === 32) {
    if (/^0+$/.test(hex) || hex === "00000000000000000000000001000000") return true;
    return hex.startsWith("0000000000000000FFFF0000") && (hex.slice(24) === "00000000" || hex.endsWith("7F"));
  }
  return false;
}

/**
 * Port → LISTEN socket inode, from /proc/net/tcp and /proc/net/tcp6. A socket
 * bound to loopback or the wildcard (what the probe on 127.0.0.1 reaches) wins
 * over one bound to another address; otherwise the first seen (IPv4) wins.
 */
export function listenInodes(fs: ProcFs, root = "/proc"): Map<number, number> {
  const out = new Map<number, number>();
  const reach = new Map<number, boolean>();
  for (const file of ["net/tcp", "net/tcp6"]) {
    const text = fs.readFile(`${root}/${file}`);
    if (text === null) continue;
    for (const line of text.split("\n").slice(1)) {
      const cols = line.trim().split(/\s+/);
      // sl local_address rem_address st tx:rx tr:tm retrnsmt uid timeout inode
      if (cols.length < 10 || cols[3] !== TCP_LISTEN) continue;
      const local = cols[1]!;
      const colon = local.lastIndexOf(":");
      const port = Number.parseInt(local.slice(colon + 1), 16);
      const inode = Number.parseInt(cols[9]!, 10);
      if (!Number.isInteger(port) || port <= 0 || !Number.isInteger(inode) || inode <= 0) continue;
      const reaches = reachesLoopback(local.slice(0, colon).toUpperCase());
      if (!out.has(port) || (reaches && reach.get(port) === false)) {
        out.set(port, inode);
        reach.set(port, reaches);
      }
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

/** A resolved listener plus when its process started (wall clock). */
export interface ResolvedListener {
  listener: EngineListener;
  /** Epoch ms the listening process started (boot time + field 22). */
  processStartMs: number;
}

/** Kernel USER_HZ: the unit of /proc/<pid>/stat start times. 100 on every
 *  Linux architecture the fleet runs (x86_64, aarch64). */
const CLK_TCK = 100;
/** An inode whose owner could not be resolved is retried after this long. */
const UNRESOLVED_RETRY_MS = 30_000;

/** Boot time (epoch seconds) from /proc/stat `btime`. */
export function bootTimeSec(fs: ProcFs, root = "/proc"): number | null {
  const m = /^btime\s+(\d+)$/m.exec(fs.readFile(`${root}/stat`) ?? "");
  return m ? Number(m[1]) : null;
}

/**
 * Port → listener, cached per socket inode: /proc/net/tcp is read once per
 * pass (cheap), and the costly /proc/<pid>/fd scan runs only when a port's
 * inode changes — i.e. when a new listener binds it. An inode whose owner the
 * scan cannot find is retried only every 30 s.
 */
export class ListenerResolver {
  private inodes = new Map<number, number>();
  private readonly cache = new Map<number, { inode: number; resolved: ResolvedListener }>();
  private readonly unresolved = new Map<number, { inode: number; at: number }>();
  private btime: number | null = null;

  constructor(
    private readonly fs: ProcFs = realProcFs,
    private readonly root = "/proc",
    private readonly now: () => number = Date.now,
  ) {}

  /** Re-reads the LISTEN table; call once per probe pass. */
  refresh(): void {
    this.inodes = listenInodes(this.fs, this.root);
    if (this.btime === null) this.btime = bootTimeSec(this.fs, this.root);
  }

  resolve(port: number): ResolvedListener | null {
    const inode = this.inodes.get(port);
    if (inode === undefined) {
      this.cache.delete(port);
      this.unresolved.delete(port);
      return null;
    }
    const hit = this.cache.get(port);
    if (hit !== undefined && hit.inode === inode) return hit.resolved;
    const miss = this.unresolved.get(port);
    if (miss !== undefined && miss.inode === inode && this.now() - miss.at < UNRESOLVED_RETRY_MS) return null;
    const pid = pidForInode(this.fs, inode, this.root);
    const startTime = pid === null ? null : processStartTime(this.fs, pid, this.root);
    if (pid === null || startTime === null || this.btime === null) {
      this.cache.delete(port);
      this.unresolved.set(port, { inode, at: this.now() });
      return null;
    }
    this.unresolved.delete(port);
    const resolved: ResolvedListener = {
      listener: { pid, startTime, inode, ...processCgroup(this.fs, pid, this.root) },
      processStartMs: this.btime * 1000 + Math.round((startTime * 1000) / CLK_TCK),
    };
    this.cache.set(port, { inode, resolved });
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
  /** When the start script exited 0 (a daemonizing recipe); null while it
   *  runs, or for records written before IRI-189. */
  scriptExitedAt: number | null;
  /** The listener recorded when this start came up; null until then. */
  listener: EngineListener | null;
}

/** Clock slack around a start for the process that start launched. */
const START_SLACK_MS = 2_000;
/** A daemonizing script launches its engine before it exits; allow this much
 *  after the exit for the engine process to appear. */
const EXIT_SLACK_MS = 10_000;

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
 *     (daemonized and Docker recipes run outside the scope) — or the same
 *     Docker container, restarted inside it (re-recorded).
 *  4. A record for this port with nothing recorded yet, whose listening
 *     process STARTED during that start (after it began, and — for a
 *     daemonizing script — before it exited) → that setup; record it. A
 *     process started later is someone else's, however long the engine takes
 *     to load before answering.
 *  Anything else is external. Without a resolved listener: unknown.
 */
export function decideOrigin(
  port: number,
  resolved: ResolvedListener | null,
  records: readonly ProvenanceRecord[],
  ownPid: number,
): OriginVerdict {
  if (resolved === null) return { origin: "unknown", setupId: null, recordFor: null };
  const { listener, processStartMs } = resolved;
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
  const sameContainer = forPort.find(
    (r) => r.listener !== null && r.listener.container !== null && r.listener.container === listener.container,
  );
  if (sameContainer !== undefined) return { origin: "irori", setupId: sameContainer.setupId, recordFor: sameContainer.setupId };
  const fresh = forPort.find(
    (r) =>
      r.listener === null &&
      processStartMs >= r.startedAt - START_SLACK_MS &&
      (r.scriptExitedAt === null || processStartMs <= r.scriptExitedAt + EXIT_SLACK_MS),
  );
  if (fresh !== undefined) return { origin: "irori", setupId: fresh.setupId, recordFor: fresh.setupId };
  return { origin: "external", setupId: null, recordFor: null };
}

/** Flags whose value names the served model, best first. */
const MODEL_FLAGS = ["--served-model-name", "--alias", "--model-path", "--model", "-m"] as const;

/** The value of `flag` in argv (`--flag value` or `--flag=value`). */
function flagValue(argv: readonly string[], flag: string): string | null {
  // `python [-u …] -m vllm.entrypoints…`: the interpreter's own -m (before any
  // script path) names a module, not a model.
  let pythonModuleAt = -1;
  if (/(^|\/)python[\d.]*$/.test(argv[0] ?? "")) {
    for (let i = 1; i < argv.length; i++) {
      if (argv[i] === "-m") {
        pythonModuleAt = i;
        break;
      }
      if (!argv[i]!.startsWith("-")) break; // a script path: later -m is the script's
    }
  }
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
  // A URL can carry credentials (`https://user:token@…`): never shipped.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return null;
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
): LlmPortSnapshot {
  if (!isLoopbackHost(snap.host)) return { ...snap, listener: null, origin: "unknown", originSetupId: null };
  const resolved = resolver.resolve(snap.port);
  const records = driver.provenanceRecords();
  const verdict = decideOrigin(snap.port, resolved, records, ownPid);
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

/**
 * IRI-191: the listener to adopt on `servePort` — only if it is still exactly
 * the process the hub saw (pid AND start time).
 */
export function adoptTarget(
  resolver: ListenerResolver,
  servePort: number,
  expect: { pid: number; startTime: number },
): { ok: true; listener: EngineListener } | { ok: false; error: string } {
  resolver.refresh();
  const now = resolver.resolve(servePort);
  if (now === null) return { ok: false, error: `nothing listens on :${servePort} any more` };
  if (now.listener.pid !== expect.pid || now.listener.startTime !== expect.startTime) {
    return { ok: false, error: `a different process now holds :${servePort} — refresh and try again` };
  }
  return { ok: true, listener: now.listener };
}
