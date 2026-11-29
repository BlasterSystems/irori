import { spawn, execFile, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer, Socket } from "node:net";
import { accessSync, appendFileSync, constants, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, existsSync, openSync, closeSync, readSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import type { BodyRetention, EngineListener, LogSource } from "@irori/core";
import { bootTicksNow, processStartTime, realProcFs, type ProcFs, type ProvenanceRecord } from "./provenance.js";
import { asCacheUser, CommandBuildError, type CacheUserCtx } from "./modelctl.js";
import { runuserWrap } from "./cache-user.js";

/**
 * Setup supervision on the agent (M5, SPEC §7 + ADR-0003): one start/stop
 * script pair per setup, spawned detached in its own process group. The stop
 * script is required; if it fails or times out, the recorded process group is
 * killed as the fallback. Engine stdout/stderr is the log: a bounded ring for
 * streaming + an append file persisted per run. Driver state is persisted in
 * the agent state dir so a restarted agent re-attaches to a still-running
 * engine (pid/pgid alive probe) and so detached drivers survive server (and
 * agent) restarts.
 */

export interface SetupDriverEvent {
  runId: string | null;
  state: "starting" | "running" | "stopping" | "stopped" | "failed";
  exitCode: number | null;
  pid: number | null;
  pgid: number | null;
  error: string | null;
}

export interface SetupDriverEvents {
  onEvent(setupId: string, event: SetupDriverEvent): void;
  onLog(setupId: string, seq: number, line: string, ts: number): void;
  /**
   * IRI-078: the durable side of the same line — routed to the agent log
   * sink (bounded queue → node buffer → hub `logs` table). Optional so test
   * drivers only implement the live path. `source` splits driver markers
   * from engine stdout from proxy lifecycle, so the hub can filter by origin.
   */
  onDurableLog?(setupId: string, entry: { runId: string | null; source: LogSource; seq: number; line: string; ts: number }): void;
}

export interface SetupDriverDeps {
  /** Persistent agent state directory (IRORI_STATE_DIR). */
  stateDir: string;
  /** modelctl binary for `path --local` (MODEL_PATH resolution). */
  modelctlPath: string;
  /** IR-120: node cache owner for MODEL_PATH resolution — a getter keeps the
   *  value fresh across config-update frames (null/absent = the agent user). */
  cacheUser?: () => string | null;
  /** The agent's own user (root); a cacheUser equal to it skips the wrap. */
  agentUser?: string;
  /** Resolves a cache owner's home + modelctl binary; null = not installed. */
  resolveLocalUser?: (user: string) => { home: string; binary: string } | null;
  /** IRI-045: resolves a cache owner's passwd home (no modelctl needed);
   *  null = unknown user. Serve execution must never silently fall back to
   *  root when a cache user is configured. */
  resolveCacheHome?: (user: string) => string | null;
  events: SetupDriverEvents;
  /** M8 capture proxy hooks (ADR-0008 §7); absent = capture unsupported. */
  capture?: SetupCaptureHooks;
  /**
   * IR-156: is anything listening on this loopback port? Injected for tests;
   * the default is a TCP connect. Used by the capture-proxy watchdog to tell a
   * daemonized engine (alive outside the recorded group) from a dead one.
   */
  engineAlive?: (port: number) => Promise<boolean>;
  /** IR-156 test seams for the watchdog windows (defaults above). */
  daemonEngineWarmupMs?: number;
  daemonLogIdleMs?: number;
  /** ADR-0017: the systemd surface for scope isolation; defaults to the real
   *  host systemd. Injected in tests. */
  scope?: ScopeSurface;
  /** The spawn used for the (possibly scope-wrapped) start script. Tests
   *  inject a recording fake so scope wrapping is asserted hermetically —
   *  the fake surface builds the argv but must not really systemd-run it. */
  startSpawn?: typeof spawn;
  /** IRI-189: procfs, injected in tests (is a recorded listener still alive). */
  procFs?: ProcFs;
  log?: (message: string) => void;
}

/** Agent-side capture proxy control surface (injected for tests). */
export interface SetupCaptureHooks {
  /** Binds `listenPort` → loopback `targetPort`; throws on bind failure.
   *  `retention` (IR-52) opts the proxy into body capture; null = off. */
  start(setupId: string, listenPort: number, targetPort: number, retention: BodyRetention | null): Promise<void>;
  /** Closes the listener; idempotent, never throws. */
  stop(setupId: string): Promise<void>;
  /** Routes a proxy log line into the setup's log ring. */
  log(setupId: string, line: string): void;
}

const LOG_RING_LINES = 1000;
const LOG_DIR = "setup-logs";
const STATE_FILE = "setups.json";

/** Size of the run log, 0 when it does not exist yet (append-only file). */
function fileSizeOrZero(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/** Last write to the run log, 0 when it does not exist (IR-156 idleness). */
function fileMtimeOrZero(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

const STOP_FALLBACK_GRACE_MS = 5_000;

/**
 * IR-156: minimum age before a daemonized run's capture proxy may be reclaimed.
 * The engine binds its loopback port only after loading weights, so a young run
 * is not evidence of death.
 */
const DAEMON_ENGINE_WARMUP_MS = 60_000;
/** The run log must also be silent for this long — a loading engine writes. */
const DAEMON_LOG_IDLE_MS = 60_000;
/** TCP connect timeout for the loopback engine-port check. */
const ENGINE_CONNECT_TIMEOUT_MS = 1_500;

/** Default engine-aliveness check: does anything accept a loopback connection? */
async function defaultEngineAlive(port: number): Promise<boolean> {
  const socket = new Socket();
  try {
    await new Promise<void>((resolve, reject) => {
      socket.setTimeout(ENGINE_CONNECT_TIMEOUT_MS);
      socket.once("connect", resolve);
      socket.once("timeout", () => reject(new Error("connect timeout")));
      socket.once("error", reject);
      socket.connect(port, "127.0.0.1");
    });
    return true;
  } catch {
    return false;
  } finally {
    socket.destroy();
  }
}

interface DriverRecord {
  setupId: string;
  runId: string;
  scriptStart: string;
  scriptStop: string;
  /** IRI-184: argv entries after each script. Optional on disk: records
   *  persisted before IRI-184 lack them and read as no arguments. */
  scriptStartArgs?: string[];
  scriptStopArgs?: string[];
  env: Record<string, string>;
  pid: number | null;
  pgid: number | null;
  startedAt: number;
  logPath: string;
  /** M8: bound proxy port and the loopback engine port behind it. */
  proxyPort: number | null;
  enginePort: number | null;
  /** IR-52: retention caps the proxy was started with (re-attach restores). */
  retention: BodyRetention | null;
  /** IRI-045: the cache user the start script runs as + its passwd home
   *  (null = agent user). Persisted so a stop after an agent restart keeps
   *  the run's execution context, even if the node setting changes mid-run. */
  runUser: string | null;
  runHome: string | null;
  /** ADR-0017: the transient scope unit holding the engine's cgroup, when the
   *  host systemd could create one. null = plain detached spawn (the engine
   *  dies with the agent unit). Recorded so stop() prefers `systemctl stop`
   *  and boot adoption can see an engine the pgid probe misses. */
  scopeUnit: string | null;
  /** IR-149: next ring seq, persisted at every state write so seqs stay
   *  monotonic across agent restarts (the ServeView panel keys by seq). */
  nextSeq: number;
  /** IRI-189: the setup's serving port as the hub sent it (absent on older
   *  hubs and on records written before IRI-189). */
  servePort?: number | null;
  /** IRI-189: the process that came up on the serving port for this start —
   *  how a daemonized or Docker engine (outside the scope) is still known to
   *  be Irori's. Persisted so it survives agent restarts. */
  listener?: EngineListener | null;
  /** IRI-189: the start in boot clock ticks (immune to wall-clock steps). */
  startedTicks?: number | null;
  /** IRI-189: when a daemonizing start script exited 0, in boot ticks — the
   *  engine (or container) it launched started before then. */
  scriptExitedTicks?: number | null;
}

interface RingEntry {
  seq: number;
  line: string;
  ts: number;
}

/** IRI-189: the recorded listener process still runs (same pid AND start
 *  time — a recycled pid is a different process). */
function listenerAlive(fs: ProcFs, listener: EngineListener): boolean {
  return processStartTime(fs, listener.pid) === listener.startTime;
}

/** Best-effort "is this process group alive" probe. */
function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM"; // exists but not ours — still running
  }
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** systemd's default PATH — the fallback when the agent env has none. */
const SYSTEMD_DEFAULT_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/**
 * ADR-0017: the systemd surface the driver uses to isolate setups from the
 * agent's own cgroup. A `systemd-run --scope` transient unit owns the start
 * script and its engine descendants, so an agent restart or crash loop
 * (KillMode=control-group default) never reaches them — the same trick the
 * agent-update transient unit uses on itself. The scope lasts exactly as
 * long as its last process, i.e. the engine's whole lifetime.
 */
export interface ScopeSurface {
  /** Whether transient scope units can be created on this host. */
  available(): boolean;
  /** Fresh unique unit name for a setup (random suffix: no collisions). */
  unitName(setupId: string): string;
  /** Wrap a spawn argv in the scope unit. */
  argv(unit: string, argv: string[]): string[];
  /** Is the unit currently active? (Boot adoption, start guard.) */
  isActive(unit: string): Promise<boolean>;
  /** Stop every process in the unit's cgroup (clean SIGTERM from systemd). */
  stop(unit: string): Promise<void>;
}

/** The real host systemd. Non-Linux or non-systemd hosts report unavailable
 *  and the driver falls back to today's plain detached spawn. */
export const systemdScope: ScopeSurface = {
  available(): boolean {
    if (process.platform !== "linux") return false;
    try {
      if (!existsSync("/run/systemd/system")) return false; // systemd is not PID 1
    } catch {
      return false;
    }
    for (const path of ["/usr/bin/systemd-run", "/bin/systemd-run"]) {
      if (isExecutable(path)) return true;
    }
    return false;
  },
  unitName(setupId: string): string {
    return `irori-setup-${setupId.replace(/-/g, "").slice(0, 8)}-${randomBytes(2).toString("hex")}`;
  },
  argv(unit: string, argv: string[]): string[] {
    return ["systemd-run", "--scope", "--quiet", `--unit=${unit}`, "--", ...argv];
  },
  async isActive(unit: string): Promise<boolean> {
    return await new Promise<boolean>((resolve) => {
      execFile("systemctl", ["is-active", unit], { timeout: 3_000 }, (err, stdout) => {
        resolve(err === null && stdout.trim() === "active");
      });
    });
  },
  async stop(unit: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      execFile("systemctl", ["stop", unit], { timeout: 15_000 }, (err) => (err === null ? resolve() : reject(err)));
    });
  },
};

/** IRI-184: a persisted argument list, tolerant of pre-IRI-184 records (no
 *  field) and of a hand-edited state file (non-string entries dropped). */
function recordArgs(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((arg): arg is string => typeof arg === "string") : [];
}

/** A cache user's serve execution context (IRI-045). */
export interface ServeWrap {
  user: string;
  home: string;
}

/**
 * Pure: spawn argv for a serve start/stop script. With a cache user the
 * ADR-0011 runuser shape applies — scrubbed HF/XDG env, the owner's HOME —
 * plus USER/LOGNAME (the agent unit's env has neither; `set -u` scripts
 * dereference them) and the ambient PATH (an engine needs more than
 * modelctl's 4-dir PATH). Without a wrap the script runs as the agent user
 * and the HOME fallback is injected at the env level instead.
 *
 * IRI-184: `args` follow the script as argv entries of their own. No shell
 * sits between the agent and the script, so an argument is never expanded or
 * split — `$(id)` reaches the script as those five characters.
 */
export function serveSpawnArgv(
  script: string,
  wrap: ServeWrap | null,
  ambientPath: string | undefined,
  args: readonly string[] = [],
): string[] {
  if (wrap === null) return [script, ...args];
  return runuserWrap(wrap.user, wrap.home, {
    PATH: ambientPath ?? SYSTEMD_DEFAULT_PATH,
    USER: wrap.user,
    LOGNAME: wrap.user,
  }, [script, ...args]);
}

/** IRI-184: a script and its arguments as one log token list (JSON-quoted
 *  when an argument holds whitespace, so the marker stays unambiguous). */
export function describeCommand(script: string, args: readonly string[] = []): string {
  return [script, ...args.map((arg) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : JSON.stringify(arg)))].join(" ");
}

/** Ephemeral free loopback port for the engine behind the capture proxy. */
async function pickFreeLoopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

export class SetupDriver {
  private readonly records = new Map<string, DriverRecord>();
  private readonly children = new Map<string, ChildProcess>();
  private readonly scope: ScopeSurface;
  private readonly startSpawn: typeof spawn;

  constructor(private readonly deps: SetupDriverDeps) {
    this.scope = deps.scope ?? systemdScope;
    this.startSpawn = deps.startSpawn ?? spawn;
  }
  private readonly rings = new Map<string, RingEntry[]>();
  private readonly seqs = new Map<string, number>();
  private readonly tailers = new Map<string, { timer: NodeJS.Timeout; offset: number; carry: string }>();
  /** IR-149/150 fix: run-log path per setup, registered in start() BEFORE the
   *  record exists so early driver markers are written durably. */
  private readonly logPaths = new Map<string, string>();
  /** IRI-078: run id per setup, same lifecycle as logPaths (kept after
   *  finish() so late stop/proxy markers carry the run they belong to). */
  private readonly runIds = new Map<string, string>();
  private readonly stopping = new Set<string>();

  /** Run-log dir, created lazily so a start before init() still lands durably. */
  private mkLogDir(): void {
    try {
      mkdirSync(join(this.deps.stateDir, LOG_DIR), { recursive: true });
    } catch {
      /* append falls back to ring-only */
    }
  }

  /** Loads persisted drivers, drops dead ones, reports live ones. ADR-0017:
   *  a scope-wrapped engine can outlive its script's process group (daemonizing
   *  engines) — dead-group records with a scope unit get one is-active probe,
   *  and an active scope re-attaches exactly like a live group. */
  async init(): Promise<void> {
    mkdirSync(join(this.deps.stateDir, LOG_DIR), { recursive: true });
    const file = join(this.deps.stateDir, STATE_FILE);
    if (!existsSync(file)) return;
    let records: DriverRecord[] = [];
    try {
      records = JSON.parse(readFileSync(file, "utf8")) as DriverRecord[];
      if (!Array.isArray(records)) records = [];
    } catch (err) {
      this.deps.log?.(`setup state unreadable, ignoring (${err instanceof Error ? err.message : String(err)})`);
      return;
    }
    const kept: DriverRecord[] = [];
    const scopeCandidates: DriverRecord[] = [];
    const procFs = this.deps.procFs ?? realProcFs;
    const reportStopped = (record: DriverRecord): void =>
      this.deps.events.onEvent(record.setupId, {
        runId: record.runId,
        state: "stopped",
        exitCode: null,
        pid: record.pid,
        pgid: record.pgid,
        error: null,
      });
    // IRI-189: a daemonized / Docker / adopted engine lives outside the
    // recorded group and scope. Its recorded listener still running is what
    // makes it Irori's: restore the record (provenance, stop script, capture
    // re-attach) without claiming a live driver — driver truth stays
    // "stopped" and the hub's probe truth keeps the row running.
    const restoreIfListenerAlive = (record: DriverRecord): boolean => {
      if (record.listener == null || !listenerAlive(procFs, record.listener)) return false;
      this.reattach(record, { announce: false });
      kept.push(record);
      return true;
    };
    for (const record of records) {
      if (record.pgid !== null && groupAlive(record.pgid)) {
        // Re-attached: the engine survived the agent restart. Its stdout/stderr
        // ride an inherited fd straight into record.logPath (IR-149), so the
        // file kept growing while the agent was gone — resume capture by
        // tailing it from EOF and seed the seq counter monotonically.
        this.reattach(record);
        kept.push(record);
      } else if (record.scopeUnit != null) {
        scopeCandidates.push(record);
      } else if (!restoreIfListenerAlive(record)) {
        reportStopped(record);
      }
    }
    for (const record of scopeCandidates) {
      const active = await this.scope.isActive(record.scopeUnit!).catch(() => false);
      if (active) {
        this.reattach(record);
        kept.push(record);
      } else if (!restoreIfListenerAlive(record)) {
        reportStopped(record);
      }
    }
    this.persist(kept);
    this.pruneRunLogs();
  }

  /** Marks a persisted record live again: ring seq, EOF tailer, capture
   *  re-attach, and the running event (the init() live-group branch body). */
  private reattach(record: DriverRecord, opts: { announce: boolean } = { announce: true }): void {
    this.records.set(record.setupId, record);
    this.runIds.set(record.setupId, record.runId);
    this.seqs.set(record.setupId, this.seedSeq(record));
    this.startTailer(record.setupId, record.logPath, "eof");
    if (record.proxyPort !== null && record.enginePort !== null && this.deps.capture !== undefined) {
      void this.deps.capture
        .start(record.setupId, record.proxyPort, record.enginePort, record.retention ?? null)
        .then(() =>
          this.deps.capture?.log(record.setupId, `driver: capture proxy re-attached :${record.proxyPort} → 127.0.0.1:${record.enginePort}`),
        )
        .catch((err: unknown) =>
          this.deps.capture?.log(
            record.setupId,
            `driver: capture proxy re-attach failed on :${record.proxyPort} (${err instanceof Error ? err.message : String(err)})`,
          ),
        );
    }
    if (!opts.announce) return;
    this.deps.events.onEvent(record.setupId, {
      runId: record.runId,
      state: "running",
      exitCode: null,
      pid: record.pid,
      pgid: record.pgid,
      error: null,
    });
  }

  /** Public log route for capture-proxy lifecycle lines (M8). IRI-078: the
   *  existing `driver:` marker prefix classifies the source — everything
   *  else routed here is proxy-internal output. */
  pushSetupLog(setupId: string, line: string): void {
    this.pushLog(setupId, line, { source: line.startsWith("driver:") ? "driver" : "proxy" });
  }

  /** Per-run log files grow with engine stdout — keep the newest few per setup. */
  private pruneRunLogs(keep = 5): void {
    try {
      const dir = join(this.deps.stateDir, LOG_DIR);
      const bySetup = new Map<string, Array<{ name: string; mtimeMs: number }>>();
      for (const entry of readdirSync(dir)) {
        // <setupId>-<runId>.log — both UUIDs, so the runId is exactly the
        // last 36 chars before the extension.
        const m = /^(.+)-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.log$/.exec(entry);
        if (m === null) continue;
        const setupId = m[1]!;
        const st = statSync(join(dir, entry));
        const list = bySetup.get(setupId) ?? [];
        list.push({ name: entry, mtimeMs: st.mtimeMs });
        bySetup.set(setupId, list);
      }
      for (const list of bySetup.values()) {
        if (list.length <= keep) continue;
        list.sort((a, b) => b.mtimeMs - a.mtimeMs);
        for (const stale of list.slice(keep)) rmSync(join(dir, stale.name), { force: true });
      }
    } catch (err) {
      this.deps.log?.(`setup log pruning skipped (${err instanceof Error ? err.message : String(err)})`);
    }
  }

  /** Agent ring for the setup (bounded, oldest dropped). */
  ring(setupId: string): RingEntry[] {
    return this.rings.get(setupId) ?? [];
  }

  /** ADR-0017: setups this agent currently supervises WITHOUT a scope unit —
   *  an agent-unit restart kills them. Empty when everything is isolated;
   *  the agent-update job refuses while this is non-empty. */
  unscoopedRunningSetups(): string[] {
    const out: string[] = [];
    for (const [setupId, record] of this.records) {
      const live = this.children.has(setupId) || (record.pgid !== null && groupAlive(record.pgid));
      if (live && record.scopeUnit === null) out.push(setupId);
    }
    return out;
  }

  /** ADR-0017: whether this host can host scope units at all (host truth for
   *  the hello frame — independent of any single setup's record). */
  hostSupportsScopes(): boolean {
    return this.scope.available();
  }

  /** Create-time `test -x` validation of script paths (no side effects). */
  validate(scripts: string[]): Array<{ script: string; ok: boolean; error: string | null }> {
    return scripts.map((script) => {
      if (script.length === 0) return { script, ok: false, error: "empty path" };
      if (isExecutable(script)) return { script, ok: true, error: null };
      if (!existsSync(script)) return { script, ok: false, error: "not found" };
      return { script, ok: false, error: "not executable (test -x failed)" };
    });
  }

  /**
   * Validates and spawns the start script. Resolves once the process is up
   * (or on validation/resolution failure) — engine readiness is the server's
   * health watcher's job.
   */
  async start(
    setupId: string,
    runId: string,
    scriptStart: string,
    scriptStop: string,
    env: Record<string, string>,
    modelPathName: string | null,
    capture: { proxyPort: number; retention: BodyRetention | null } | null = null,
    args: { start: readonly string[]; stop: readonly string[] } = { start: [], stop: [] },
    servePort: number | null = null,
  ): Promise<{ ok: boolean; error: string | null }> {
    const existing = this.records.get(setupId);
    if (existing && (this.children.has(setupId) || (existing.pgid !== null && groupAlive(existing.pgid)))) {
      return { ok: false, error: "setup is already running" };
    }
    if (existing?.scopeUnit != null && (await this.scope.isActive(existing.scopeUnit))) {
      // ADR-0017: the engine daemonized out of its process group but its scope
      // still holds it — a second start would double-bind the ports.
      return { ok: false, error: "setup is already running (systemd scope still active)" };
    }
    // IR-150: every launch attempt and its outcome enter the log ring (and
    // from there the shared feed) — a plain start used to be silent until the
    // engine printed, and pre-spawn failures left only a bare failed
    // setup-state transition with no reason. The run-log path is registered
    // before the first marker so those early lines also reach the durable
    // file (review fix: the ring alone is not what an operator tails).
    this.mkLogDir();
    this.logPaths.set(setupId, join(this.deps.stateDir, LOG_DIR, `${setupId}-${runId}.log`));
    this.runIds.set(setupId, runId);
    this.pushLog(setupId, `driver: starting ${describeCommand(scriptStart, args.start)}`);
    const startFailed = (error: string): { ok: false; error: string } => {
      this.pushLog(setupId, `driver: start failed: ${error}`);
      return { ok: false, error };
    };
    if (!isExecutable(scriptStart)) {
      return startFailed(`start script is not executable: ${scriptStart} (test -x failed)`);
    }
    if (scriptStop.length === 0) {
      return startFailed("a stop script is required — launch refused");
    }
    if (!isExecutable(scriptStop)) {
      return startFailed(`stop script is not executable: ${scriptStop} (test -x failed)`);
    }

    // IRI-045: resolve the serve execution context before anything binds —
    // a configured-but-unresolvable cache user refuses the start instead of
    // silently running root (the ADR-0011 rule).
    let wrap: ServeWrap | null = null;
    try {
      wrap = this.resolveServeWrap();
    } catch (err) {
      return startFailed(err instanceof Error ? err.message : String(err));
    }

    const finalEnv = { ...env };
    if (modelPathName !== null) {
      const resolved = await this.resolveModelPath(modelPathName);
      if (resolved.path === null) {
        return startFailed(
          `MODEL_PATH resolution failed for ${modelPathName} (modelctl path --local)${resolved.error === null ? "" : `: ${resolved.error}`}`,
        );
      }
      finalEnv.MODEL_PATH = resolved.path;
    }

    // Capture mode: bind the proxy BEFORE spawn; the engine gets a fresh
    // loopback port via $PORT (the documented contract for flagged setups).
    let enginePort: number | null = null;
    if (capture !== null) {
      if (this.deps.capture === undefined) {
        return startFailed("capture requested but this agent has no capture proxy support");
      }
      enginePort = await pickFreeLoopbackPort();
      try {
        await this.deps.capture.start(setupId, capture.proxyPort, enginePort, capture.retention ?? null);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return startFailed(`capture proxy bind failed on :${capture.proxyPort} — ${message}`);
      }
      finalEnv.PORT = String(enginePort);
    }

    // HOME fallback for the unwrapped case: the agent's systemd unit is
    // HOME-less (systemd sets no HOME for system services), so `set -u`
    // start/stop scripts dereferencing $HOME die unbound. Default to the
    // agent user's passwd home; the wrapped case gets its HOME from the
    // runuser argv instead.
    if (wrap === null && finalEnv.HOME === undefined && process.env.HOME === undefined) {
      finalEnv.HOME = homedir();
    }

    const logPath = this.logPaths.get(setupId) ?? join(this.deps.stateDir, LOG_DIR, `${setupId}-${runId}.log`);
    const serviceArgv = serveSpawnArgv(scriptStart, wrap, process.env.PATH, args.start);
    // ADR-0017: when systemd can host a transient scope, the script (and its
    // engine descendants) leave the agent unit's cgroup — an agent restart or
    // crash loop no longer kills the engine. The wrap costs nothing when
    // systemd is unavailable (macOS dev, containers).
    const scopeUnit = this.scope.available() ? this.scope.unitName(setupId) : null;
    const argv = scopeUnit === null ? serviceArgv : this.scope.argv(scopeUnit, serviceArgv);
    // IR-149: the engine writes stdout/stderr straight into the run log
    // through an inherited fd, so output keeps flowing while the agent is
    // down and init() resumes tailing the file after a restart. If the fd
    // cannot be opened (broken state dir), fall back to pipe capture.
    let logFd: number | null = null;
    try {
      logFd = openSync(logPath, "a");
    } catch (err) {
      this.deps.log?.(`setup log open failed (${err instanceof Error ? err.message : String(err)})`);
    }
    // Everything in the file so far is the driver's own pre-spawn markers.
    // Tail from here (never from 0) so the tailer cannot re-emit them as
    // engine lines; measured BEFORE spawn so no engine byte is skipped.
    const tailFrom = logFd === null ? 0 : fileSizeOrZero(logPath);
    const child = this.startSpawn(argv[0]!, argv.slice(1), {
      detached: true,
      stdio: logFd !== null ? ["ignore", logFd, logFd] : ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...finalEnv },
    });
    if (logFd !== null) closeSync(logFd); // the child holds its own copy
    const record: DriverRecord = {
      setupId,
      runId,
      scriptStart,
      scriptStop,
      scriptStartArgs: [...args.start],
      scriptStopArgs: [...args.stop],
      env: finalEnv,
      pid: child.pid ?? null,
      pgid: child.pid ?? null, // detached → the child leads its own group
      startedAt: Date.now(),
      logPath,
      proxyPort: capture !== null ? capture.proxyPort : null,
      enginePort,
      retention: capture !== null ? capture.retention ?? null : null,
      runUser: wrap?.user ?? null,
      runHome: wrap?.home ?? null,
      scopeUnit,
      nextSeq: 0,
      servePort,
      listener: null,
      startedTicks: bootTicksNow(this.deps.procFs ?? realProcFs),
      scriptExitedTicks: null,
    };
    this.records.set(setupId, record);
    this.children.set(setupId, child);
    this.seqs.set(setupId, 0);
    this.persist([...this.records.values()]);
    if (scopeUnit !== null) {
      this.pushLog(setupId, `driver: engine isolated in systemd scope ${scopeUnit} (survives agent restarts)`);
    }
    if (logFd !== null) {
      // Engine output reaches the file through its own fd — tail it into the
      // ring + setup-log frames (IR-149) from the marker boundary.
      this.startTailer(setupId, logPath, tailFrom);
    }
    if (wrap !== null) {
      this.pushLog(setupId, `driver: serving as cache user ${wrap.user} (HOME=${wrap.home})`);
    }
    if (capture !== null) {
      this.pushLog(setupId, `driver: capture proxy :${capture.proxyPort} → 127.0.0.1:${enginePort} (requests captured, engine on loopback)`);
    }

    const onChunk = (buf: Buffer): void => {
      for (const line of buf.toString("utf8").split(/\r\n|\r|\n/)) {
        if (line.length > 0) this.pushLog(setupId, line, { source: "engine" });
      }
    };
    child.stdout?.on("data", onChunk);
    child.stderr?.on("data", onChunk);
    child.on("error", (err) => {
      this.pushLog(setupId, `driver: spawn failed: ${err.message}`);
      // The proxy is already bound — a leaked listener would EADDRINUSE the
      // next start attempt and serve 502s until the agent restarts.
      void this.stopCaptureProxy(setupId, record.proxyPort).then(() => {
        // Mirror the exit path: the server must learn the run failed (node
        // emits 'exit' only MAYBE alongside 'error' for a failed spawn).
        this.deps.events.onEvent(setupId, {
          runId: record.runId,
          state: "failed",
          exitCode: null,
          pid: record.pid,
          pgid: record.pgid,
          error: `spawn failed: ${err.message}`,
        });
        this.finish(setupId, null, `spawn failed: ${err.message}`);
      });
    });
    child.on("exit", async (code) => {
      if (this.stopping.has(setupId)) return; // stop() reports the outcome
      this.pushLog(setupId, `driver: start script exited with code ${code ?? "null"}`);
      // exit 0 → the script completed (blocking or daemonizing); nonzero is a
      // failure. Whether the engine is up is derived from the LLM probe.
      this.deps.events.onEvent(setupId, {
        runId: record.runId,
        state: code === 0 ? "stopped" : "failed",
        exitCode: code,
        pid: record.pid,
        pgid: record.pgid,
        error: code === 0 ? null : `start script exited with code ${code}`,
      });
      this.children.delete(setupId);
      if (code === 0) {
        record.scriptExitedTicks = bootTicksNow(this.deps.procFs ?? realProcFs);
        // Daemonizing pattern (docker start …, setsid …): the engine outlives
        // the script. Retain the record so stop() can reach the engine and
        // the start guard refuses a double start — polls still report driver
        // truth from the record (a dead group reports stopped, and only a
        // start's own exit event may promote via the probe).
        this.persist([...this.records.values()]);
        return;
      }
      await this.stopCaptureProxy(setupId, record.proxyPort);
      this.finish(setupId, code, `start script exited with code ${code}`);
    });

    this.deps.events.onEvent(setupId, {
      runId,
      state: "running",
      exitCode: null,
      pid: record.pid,
      pgid: record.pgid,
      error: null,
    });
    return { ok: true, error: null };
  }

  /**
   * Runs the stop script, then enforces the recorded process group:
   * at `gracefulMs` the recorded group gets the TERM→KILL fallback while the
   * stop script keeps running (it may manage an external engine — killing it
   * mid-call would abort the very stop it performs). The script itself gets
   * `gracefulMs + 30 s`; a still-running script is killed and reported.
   */
  async stop(setupId: string, gracefulMs: number): Promise<{ ok: boolean; error: string | null }> {
    const record = this.records.get(setupId);
    if (!record) return { ok: false, error: "setup is not running" };
    if (this.stopping.has(setupId)) return { ok: false, error: "stop already in progress" };
    this.stopping.add(setupId);
    this.deps.events.onEvent(setupId, {
      runId: record.runId,
      state: "stopping",
      exitCode: null,
      pid: record.pid,
      pgid: record.pgid,
      error: null,
    });

    let stopError: string | null = null;
    if (isExecutable(record.scriptStop)) {
      this.pushLog(setupId, `driver: running stop script ${describeCommand(record.scriptStop, recordArgs(record.scriptStopArgs))}`);
      const { promise: scriptDone, resolve: settleScript } = Promise.withResolvers<void>();
      const exit = this.spawnStopScript(setupId, record, settleScript);

      // Fallback deadline: the recorded group must die even if the script
      // hangs or fails — TERM, then KILL after the grace.
      const fallback = setTimeout(() => {
        if (record.pgid !== null && groupAlive(record.pgid)) {
          this.pushLog(setupId, "driver: grace elapsed — killing recorded process group (SIGTERM)");
          try {
            process.kill(-record.pgid, "SIGTERM");
          } catch {}
          setTimeout(() => {
            if (record.pgid !== null && groupAlive(record.pgid)) {
              try {
                process.kill(-record.pgid, "SIGKILL");
              } catch {}
            }
          }, STOP_FALLBACK_GRACE_MS).unref();
        }
      }, gracefulMs);
      fallback.unref();

      // The script's own leash: gracefulMs for its work + 30 s slack.
      const scriptCap = setTimeout(() => {
        stopError = `stop script timed out after ${gracefulMs + 30_000} ms`;
        if (exit.pgid !== null) {
          try {
            process.kill(-exit.pgid, "SIGKILL");
          } catch {}
        }
        settleScript();
      }, gracefulMs + 30_000);
      scriptCap.unref();
      await scriptDone;
      clearTimeout(scriptCap);
      clearTimeout(fallback);
      if (exit.code !== null && exit.code !== 0 && stopError === null) {
        stopError = `stop script exited with code ${exit.code}`;
        this.pushLog(setupId, `driver: ${stopError}`);
      }
      await this.stopScope(setupId, record);
      await this.drainGroup(setupId, record.pgid);
    } else {
      stopError = `stop script is not executable: ${record.scriptStop}`;
      this.pushLog(setupId, `driver: ${stopError}`);
      await this.stopScope(setupId, record);
      await this.drainGroup(setupId, record.pgid, gracefulMs);
    }

    this.stopping.delete(setupId);
    await this.stopCaptureProxy(setupId, record.proxyPort);
    this.finish(setupId, null, stopError);
    this.deps.events.onEvent(setupId, {
      runId: record.runId,
      state: "stopped",
      exitCode: null,
      pid: record.pid,
      pgid: record.pgid,
      error: stopError,
    });
    return stopError === null ? { ok: true, error: null } : { ok: false, error: stopError };
  }

  /** ADR-0017: stop the setup's scope unit (SIGTERM to the whole cgroup —
   *  reaches daemonized engines the recorded pgid misses). After the stop
   *  script, never before; the drainGroup fallback still enforces the pgid. */
  private async stopScope(setupId: string, record: DriverRecord): Promise<void> {
    if (record.scopeUnit === null) return;
    try {
      await this.scope.stop(record.scopeUnit);
      this.pushLog(setupId, `driver: stopped scope ${record.scopeUnit}`);
    } catch (err) {
      this.pushLog(setupId, `driver: scope stop failed (${err instanceof Error ? err.message : String(err)}) — process-group fallback applies`);
    }
  }

  /** Closes the capture proxy for a setup (idempotent, fail-open). */
  private async stopCaptureProxy(setupId: string, proxyPort: number | null): Promise<void> {
    if (proxyPort === null || this.deps.capture === undefined) return;
    try {
      await this.deps.capture.stop(setupId);
      this.pushLog(setupId, `driver: capture proxy closed (:${proxyPort})`);
    } catch (err) {
      this.pushLog(setupId, `driver: capture proxy stop failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Waits for the recorded group to die; TERM→KILL fallback when still alive. */
  private async drainGroup(setupId: string, pgid: number | null, graceMs = 5_000): Promise<void> {
    if (pgid === null || !groupAlive(pgid)) return;
    this.pushLog(setupId, "driver: recorded process group still alive — killing it (SIGTERM)");
    try {
      process.kill(-pgid, "SIGTERM");
    } catch {}
    const deadline = Date.now() + graceMs;
    while (Date.now() < deadline && groupAlive(pgid)) {
      await new Promise((r) => setTimeout(r, 250));
    }
    if (groupAlive(pgid)) {
      try {
        process.kill(-pgid, "SIGKILL");
      } catch {}
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  /** Replies to a server status poll with the current driver truth. */
  reportStatus(setupId: string): void {
    const record = this.records.get(setupId);
    if (!record) {
      this.deps.events.onEvent(setupId, {
        runId: null,
        state: "stopped",
        exitCode: null,
        pid: null,
        pgid: null,
        error: null,
      });
      return;
    }
    const child = this.children.get(setupId);
    const alive = (child !== undefined && child.exitCode === null) || (record.pgid !== null && groupAlive(record.pgid));
    if (!alive) {
      // IR-156: the driver is the only owner of the capture proxy, so the
      // driver must also be the one that releases it. A daemonized run whose
      // engine then died left the listener bound forever — the port stayed
      // occupied (the recipe's own restart failed with "port already in use")
      // until someone pressed Stop. Reclaim on the same truth that reports
      // stopped.
      void this.reclaimIfDead(setupId, record);
    }
    this.deps.events.onEvent(setupId, {
      runId: record.runId,
      state: alive ? "running" : "stopped",
      exitCode: null,
      pid: record.pid,
      pgid: record.pgid,
      error: null,
    });
  }

  /**
   * IR-156: release the capture proxy (and the retained record) of a run that
   * is verifiably over: no child, dead process group, nothing answering the
   * engine port, and no run-log traffic for a while. The grace windows keep a
   * legitimately slow daemonizing engine (weights still loading, port not bound
   * yet, log still streaming) from being torn down.
   */
  private async reclaimIfDead(setupId: string, record: DriverRecord): Promise<void> {
    if (record.proxyPort === null || record.enginePort === null) return; // nothing leaked
    if (this.stopping.has(setupId)) return; // stop() owns the teardown
    if (this.records.get(setupId) !== record) return; // superseded by a newer run
    const child = this.children.get(setupId);
    if (child !== undefined && child.exitCode === null) return;
    if (record.pgid !== null && groupAlive(record.pgid)) return;
    // Both windows must pass: a young run may still be loading weights (the
    // engine binds late) and a loading engine keeps writing its run log.
    const ageMs = Date.now() - record.startedAt;
    const idleMs = Date.now() - fileMtimeOrZero(record.logPath);
    if (ageMs < (this.deps.daemonEngineWarmupMs ?? DAEMON_ENGINE_WARMUP_MS)) return;
    if (idleMs < (this.deps.daemonLogIdleMs ?? DAEMON_LOG_IDLE_MS)) return;
    if (await this.engineAlive(record.enginePort)) return; // engine lives outside the group
    // Re-check: the connect check is async, a new run may have taken over.
    if (this.records.get(setupId) !== record) return;
    this.pushLog(
      setupId,
      `driver: engine on :${record.enginePort} is gone — releasing capture proxy :${record.proxyPort}`,
    );
    await this.stopCaptureProxy(setupId, record.proxyPort);
    this.finish(setupId, null, `engine on port ${record.enginePort} stopped answering`);
  }

  private async engineAlive(port: number): Promise<boolean> {
    return (this.deps.engineAlive ?? defaultEngineAlive)(port);
  }

  /** Spawns the stop script (own group); logs its output; resolves on exit. */
  private spawnStopScript(
    setupId: string,
    record: DriverRecord,
    settle: () => void,
  ): { pgid: number | null; code: number | null } {
    // The stop script runs in the run's execution context (IRI-045): the
    // persisted run user, even if the node's cache user changed mid-run —
    // the script must reach an engine owned by the user that started it.
    // typeof checks, not !== null: records persisted before IRI-045 lack the
    // fields entirely.
    const wrap =
      typeof record.runUser === "string" && typeof record.runHome === "string"
        ? { user: record.runUser, home: record.runHome }
        : null;
    // IRI-184: the run's own stop arguments — a setup edited mid-run still
    // stops with what it was started under.
    const argv = serveSpawnArgv(record.scriptStop, wrap, process.env.PATH, recordArgs(record.scriptStopArgs));
    const env = { ...process.env, ...record.env };
    // Pre-IRI-045 records carry no HOME; the HOME-less agent unit would break
    // `set -u` stop scripts the same way the start did.
    if (wrap === null && env.HOME === undefined) env.HOME = homedir();
    const stop = spawn(argv[0]!, argv.slice(1), {
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const handle = { pgid: stop.pid ?? null, code: null as number | null };
    const onChunk = (buf: Buffer): void => {
      for (const line of buf.toString("utf8").split(/\r\n|\r|\n/)) {
        if (line.length > 0) this.pushLog(setupId, `stop: ${line}`, { source: "system" });
      }
    };
    stop.stdout?.on("data", onChunk);
    stop.stderr?.on("data", onChunk);
    stop.on("error", (err) => {
      this.pushLog(setupId, `driver: stop script failed to run: ${err.message}`);
      handle.code = -1;
      settle();
    });
    stop.on("exit", (code) => {
      handle.code = code;
      settle();
    });
    return handle;
  }

  /** IRI-045: the node's cache user (≠ agent user) → its passwd home; null =
   *  run as the agent user. Throws CommandBuildError when the user has no
   *  passwd entry — never a silent root fallback (the ADR-0011 rule). Serve
   *  needs no per-user modelctl, so resolution is passwd-only. */
  private resolveServeWrap(): ServeWrap | null {
    const user = (this.deps.cacheUser?.() ?? "").trim() || null;
    if (user === null || user === (this.deps.agentUser ?? "root")) return null;
    const home = this.deps.resolveCacheHome?.(user) ?? null;
    if (home === null) {
      throw new CommandBuildError(
        `serve start: no passwd entry for cache user "${user}" — create that user on this node or clear the node's cache user setting`,
      );
    }
    return { user, home };
  }

  /** `modelctl path --local NAME` → first stdout line, resolved as the node's
   *  cache user when one is set (IR-120): the modelctl registration lives in
   *  that user's home, so a root invocation would silently miss it. */
  private resolveModelPath(name: string): Promise<{ path: string | null; error: string | null }> {
    const ctx: CacheUserCtx = {
      cacheUser: this.deps.cacheUser?.() ?? null,
      agentUser: this.deps.agentUser,
      resolveLocalUser: this.deps.resolveLocalUser,
    };
    let argv: string[];
    try {
      const built = asCacheUser(["path", "--local", name], ctx, "model-path");
      argv = built.raw === true ? built.argv : [this.deps.modelctlPath, ...built.argv];
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.deps.log?.(`modelctl path --local ${name} failed: ${message}`);
      return Promise.resolve({ path: null, error: message });
    }
    const { promise, resolve } = Promise.withResolvers<{ path: string | null; error: string | null }>();
    execFile(argv[0]!, argv.slice(1), { timeout: 20_000 }, (err, stdout, stderr) => {
      if (err) {
        const detail = String(stderr ?? "").split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? err.message;
        this.deps.log?.(`modelctl path --local ${name} failed: ${detail}`);
        resolve({ path: null, error: detail });
        return;
      }
      const line = stdout.split("\n").map((l) => l.trim()).find((l) => l.length > 0);
      resolve({ path: line ?? null, error: line === undefined ? "no output" : null });
    });
    return promise;
  }

  private pushLog(
    setupId: string,
    line: string,
    opts?: { durable?: boolean; source?: LogSource },
  ): void {
    const seq = this.seqs.get(setupId) ?? 0;
    const entry: RingEntry = { seq, line, ts: Date.now() };
    this.seqs.set(setupId, seq + 1);
    const ring = this.rings.get(setupId) ?? [];
    ring.push(entry);
    if (ring.length > LOG_RING_LINES) ring.splice(0, ring.length - LOG_RING_LINES);
    this.rings.set(setupId, ring);
    // IR-149/150 fix: the engine writes its own stdout/stderr into the run log
    // through the inherited fd, so pushLog no longer mirrors lines to the file
    // — driver and stop-script markers were hub/ring-only, and the durable log
    // an operator tails on the node lost exactly the lines explaining a start
    // attempt. Mirror them here (tailer-sourced engine lines are already in
    // the file: durable:false). Appending moves the tailer's read offset past
    // our own bytes so the file is never re-emitted as a duplicate; when a
    // drain is mid-flight the offset is left alone (a duplicate, never a skip).
    if (opts?.durable !== false) {
      const path = this.records.get(setupId)?.logPath ?? this.logPaths.get(setupId);
      if (path !== undefined) {
        try {
          // The engine writes raw bytes: the file may end MID-LINE (block-
          // buffered flushes, \r progress repaints). Without a separator the
          // marker would glue onto that line and both become unreadable.
          const size = fileSizeOrZero(path);
          let prefix = "";
          if (size > 0) {
            const fd = openSync(path, "r");
            try {
              const last = Buffer.alloc(1);
              readSync(fd, last, 0, 1, size - 1);
              if (last[0] !== 0x0a) prefix = "\n";
            } finally {
              closeSync(fd);
            }
          }
          const buf = Buffer.from(`${prefix}${line}\n`);
          appendFileSync(path, buf);
          // Move the tailer past our own bytes ONLY when it had fully drained
          // first (offset === size, since drains are synchronous). Otherwise
          // the bump would skip engine bytes that were never read — a
          // duplicate marker frame is the lesser evil.
          const tailer = this.tailers.get(setupId);
          if (tailer !== undefined && tailer.offset === size) tailer.offset += buf.length;
        } catch {
          /* state dir unwritable — the ring/feed still carries the line */
        }
      }
    }
    this.deps.events.onLog(setupId, entry.seq, entry.line, entry.ts);
    // IRI-078: every ring line also goes durable (bounded queue, never
    // blocks here — the sink's emit is O(1)). Note this is independent of
    // the file-mirror `durable` flag above: tailer-sourced engine lines skip
    // the file (the engine wrote them) but MUST reach the hub store.
    this.deps.events.onDurableLog?.(setupId, {
      runId: this.runIds.get(setupId) ?? null,
      source: opts?.source ?? "driver",
      seq: entry.seq,
      line: entry.line,
      ts: entry.ts,
    });
  }

  private finish(setupId: string, exitCode: number | null, error: string | null): void {
    const record = this.records.get(setupId);
    this.children.delete(setupId);
    this.drainTailer(setupId);
    this.stopTailer(setupId);
    // logPaths keeps this run's file so late markers (stop script outcome,
    // capture-proxy close) still land durably; start() overwrites it per run.
    if (record) {
      this.records.delete(setupId);
      this.persist([...this.records.values()]);
    }
    void exitCode;
    void error;
  }

  /**
   * IRI-191: take over an engine started outside Irori. Nothing is spawned:
   * the record holds the setup's scripts (Stop runs the stop script) and the
   * listener now on the serving port, so provenance reads it as this setup's.
   */
  adopt(
    setupId: string,
    runId: string,
    scriptStart: string,
    scriptStop: string,
    env: Record<string, string>,
    args: { start: readonly string[]; stop: readonly string[] },
    servePort: number,
    listener: EngineListener,
  ): { ok: boolean; error: string | null } {
    const existing = this.records.get(setupId);
    if (existing && (this.children.has(setupId) || (existing.pgid !== null && groupAlive(existing.pgid)))) {
      return { ok: false, error: "setup is already running" };
    }
    if (!isExecutable(scriptStop)) return { ok: false, error: `stop script is not executable: ${scriptStop} (test -x failed)` };
    let wrap: ServeWrap | null = null;
    try {
      wrap = this.resolveServeWrap();
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    this.mkLogDir();
    const logPath = join(this.deps.stateDir, LOG_DIR, `${setupId}-${runId}.log`);
    this.logPaths.set(setupId, logPath);
    this.runIds.set(setupId, runId);
    const record: DriverRecord = {
      setupId,
      runId,
      scriptStart,
      scriptStop,
      scriptStartArgs: [...args.start],
      scriptStopArgs: [...args.stop],
      env: { ...env },
      // Never a group to signal: the engine is not ours to kill by pgid.
      pid: null,
      pgid: null,
      startedAt: Date.now(),
      logPath,
      proxyPort: null,
      enginePort: null,
      retention: null,
      runUser: wrap?.user ?? null,
      runHome: wrap?.home ?? null,
      scopeUnit: null,
      nextSeq: this.seqs.get(setupId) ?? 0,
      servePort,
      listener,
    };
    this.records.set(setupId, record);
    if (!this.seqs.has(setupId)) this.seqs.set(setupId, 0);
    this.persist([...this.records.values()]);
    this.pushLog(setupId, `driver: adopted the engine on :${servePort} (pid ${listener.pid}), started outside Irori — Stop runs this setup's stop script`);
    return { ok: true, error: null };
  }

  /** IRI-189: what provenance needs from every live driver record. */
  provenanceRecords(): ProvenanceRecord[] {
    return [...this.records.values()].map((r) => ({
      setupId: r.setupId,
      servePort: r.servePort ?? null,
      proxyPort: r.proxyPort,
      enginePort: r.enginePort,
      scopeUnit: r.scopeUnit,
      startedAt: r.startedAt,
      startedTicks: r.startedTicks ?? null,
      scriptExitedTicks: r.scriptExitedTicks ?? null,
      listener: r.listener ?? null,
    }));
  }

  /** IRI-189: remember the process that came up for this start. */
  recordListener(setupId: string, listener: EngineListener): void {
    const record = this.records.get(setupId);
    if (record === undefined) return;
    record.listener = listener;
    this.persist([...this.records.values()]);
  }

  private persist(records: DriverRecord[]): void {
    // Stamp the live seq counter onto each surviving record (IR-149) so a
    // re-attach resumes numbering where this process left off.
    for (const record of records) {
      const live = this.seqs.get(record.setupId);
      if (live !== undefined) record.nextSeq = live;
    }
    try {
      writeFileSync(join(this.deps.stateDir, STATE_FILE), JSON.stringify(records, null, 2));
    } catch (err) {
      this.deps.log?.(`failed to persist setup state (${err instanceof Error ? err.message : String(err)})`);
    }
  }

  /** IR-149: seed the seq counter for a re-attached run. Pre-IR-149 records
   *  lack nextSeq — fall back to 0 (their lines are gone from the ring too). */
  private seedSeq(record: DriverRecord): number {
    return typeof record.nextSeq === "number" && Number.isFinite(record.nextSeq) ? record.nextSeq : 0;
  }

  /**
   * Starts tailing the run log into the ring + setup-log frames. `from` = 0
   * for a fresh run (the file was just opened), "eof" for a re-attach (the
   * backlog written while the agent was down stays in the durable file; the
   * live view joins from now, per IR-149).
   */
  private startTailer(setupId: string, logPath: string, from: number | "eof"): void {
    this.stopTailer(setupId);
    let offset = 0;
    if (from === "eof") {
      offset = fileSizeOrZero(logPath); // no file yet — the engine wrote nothing
    } else {
      offset = from;
    }
    const tailer = { timer: setInterval(() => this.drainTailer(setupId), 250), offset, carry: "" };
    tailer.timer.unref();
    this.tailers.set(setupId, tailer);
  }

  /** Reads whatever the engine appended since the last drain; emits lines. */
  private drainTailer(setupId: string): void {
    const tailer = this.tailers.get(setupId);
    const record = this.records.get(setupId);
    if (tailer === undefined || record === undefined) return;
    let fd: number | null = null;
    try {
      fd = openSync(record.logPath, "r");
      const size = statSync(record.logPath).size;
      if (size < tailer.offset) tailer.offset = 0; // truncated/rotated
      if (size === tailer.offset) return;
      const chunk = Buffer.alloc(Math.min(size - tailer.offset, 256 * 1024));
      let emitted = false;
      for (;;) {
        const read = readSync(fd, chunk, 0, chunk.length, tailer.offset);
        if (read === 0) break;
        tailer.offset += read;
        const text = tailer.carry + chunk.toString("utf8", 0, read);
        const parts = text.split(/\r\n|\r|\n/);
        tailer.carry = parts.pop() ?? "";
        for (const line of parts) {
          if (line.length > 0) {
            // Already in the durable file — don't mirror it back (durable:false),
            // but it still ships to the hub store as an engine line (IRI-078).
            this.pushLog(setupId, line, { durable: false, source: "engine" });
            emitted = true;
          }
        }
        if (read < chunk.length) break;
      }
      if (emitted) this.persist([...this.records.values()]); // keep nextSeq fresh
    } catch {
      // File missing or unreadable — keep the timer; a slow filesystem or a
      // pruned file must not kill the tail (finish() clears it at run end).
    } finally {
      if (fd !== null) closeSync(fd);
    }
  }

  private stopTailer(setupId: string): void {
    const tailer = this.tailers.get(setupId);
    if (tailer === undefined) return;
    clearInterval(tailer.timer);
    this.tailers.delete(setupId);
  }
}
