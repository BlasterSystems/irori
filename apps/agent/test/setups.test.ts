import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, existsSync, chmodSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describeCommand, serveSpawnArgv, SetupDriver, type SetupDriverEvent, type ScopeSurface } from "../src/setups.js";

/** The harness records the setupId alongside the event (the source splits them). */
type RecordedEvent = SetupDriverEvent & { setupId: string };
type RecordedLog = { setupId: string; seq: number; line: string; ts: number };

const ID = "0b6c1c26-1f1e-4a2f-9c2a-9d6a2f7b1e01";
const RUN = "0b6c1c26-1f1e-4a2f-9c2a-9d6a2f7b1e02";
const UUID3 = "0b6c1c26-1f1e-4a2f-9c2a-9d6a2f7b1e03";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function makeDir(): string {
  const d = mkdtempSync(join(tmpdir(), "irori-setup-"));
  dirs.push(d);
  return d;
}

interface Harness {
  driver: SetupDriver;
  dir: string;
  events: RecordedEvent[];
  logs: RecordedLog[];
}

function makeHarness(modelctlScript?: string): Harness {
  const dir = makeDir();
  const events: RecordedEvent[] = [];
  const logs: RecordedLog[] = [];
  const driver = new SetupDriver({
    scope: noScope,
    stateDir: dir,
    modelctlPath: modelctlScript ?? "/nonexistent-modelctl",
    events: {
      onEvent: (setupId, event) => events.push({ setupId, ...event }),
      onLog: (setupId, seq, line, ts) => logs.push({ setupId, seq, line, ts }),
    },
    log: () => {},
  });
  driver.init();
  return { driver, dir, events, logs };
}

function script(dir: string, name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/bash\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

async function waitFor(pred: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe("SetupDriver", () => {
  let h: Harness;
  beforeEach(() => {
    h = makeHarness();
  });

  it("validates scripts and refuses to launch without an executable stop script", async () => {
    const dir = makeDir();
    const start = script(dir, "start.sh", "sleep 30");
    const notExec = join(dir, "not-exec.sh");
    writeFileSync(notExec, "#!/bin/bash\ntrue\n");

    const noStop = await h.driver.start(ID, RUN, start, "", {}, null);
    expect(noStop.ok).toBe(false);
    expect(noStop.error).toContain("stop script is required");

    const badStart = await h.driver.start(ID, RUN, notExec, start, {}, null);
    expect(badStart.ok).toBe(false);
    expect(badStart.error).toContain("not executable");

    const badStop = await h.driver.start(ID, RUN, start, notExec, {}, null);
    expect(badStop.ok).toBe(false);
    expect(badStop.error).toContain("not executable");

    const validation = h.driver.validate([start, notExec, join(dir, "missing.sh")]);
    expect(validation[0]!.ok).toBe(true);
    expect(validation[1]!.ok).toBe(false);
    expect(validation[1]!.error).toContain("not executable");
    expect(validation[2]!.ok).toBe(false);
    expect(validation[2]!.error).toContain("not found");
  });

  it("spawns the start script detached, captures logs, and stops via the stop script", async () => {
    const dir = makeDir();
    const marker = join(dir, "engine.touch");
    const start = script(dir, "start.sh", `touch "${marker}"; echo engine: listening on 0.0.0.0:8081; echo -e "progress 45% 1.00MB/s\\rprogress 64% 2.00MB/s"; sleep 60`);
    const stop = script(dir, "stop.sh", "echo stop: graceful");
    const result = await h.driver.start(ID, RUN, start, stop, { PORT: "8081" }, null);
    expect(result.ok).toBe(true);

    await waitFor(() => h.logs.some((l) => l.line.includes("listening on 0.0.0.0:8081")));
    await waitFor(() => h.logs.some((l) => l.line.includes("progress 64% 2.00MB/s")));
    expect(h.events[0]).toMatchObject({ setupId: ID, state: "running" });
    // \r-split progress chunks stream as lines
    expect(h.logs.some((l) => l.line.includes("progress 45%"))).toBe(true);
    const logFile = join(h.dir, "setup-logs", `${ID}-${RUN}.log`);
    expect(existsSync(logFile)).toBe(true);
    // Review fix (IR-149/150): the ENGINE writes the file through its inherited
    // fd, and the driver's own markers must be mirrored there too — the ring is
    // live-only, the file is what an operator tails on the node.
    expect(readFileSync(logFile, "utf8")).toContain("driver: starting");
    expect(readFileSync(logFile, "utf8")).toContain("engine: listening on 0.0.0.0:8081");
    // …and the tailer must not re-emit our own appends as duplicates.
    expect(h.logs.filter((l) => l.line.startsWith("driver: starting")).length).toBe(1);

    const stopped = await h.driver.stop(ID, 2000);
    expect(stopped.ok).toBe(true);
    expect(stopped.error).toBeNull();
    await waitFor(() => h.events.some((e) => e.state === "stopped"));
    // the stop script's output lands in the log ring
    expect(h.logs.some((l) => l.line.includes("stop: graceful"))).toBe(true);
    // …and durably in the file, alongside the stop markers.
    expect(readFileSync(logFile, "utf8")).toContain("driver: running stop script");
    expect(h.logs.filter((l) => l.line.includes("stop: graceful")).length).toBe(1);
  });

  it("keeps durable markers on their own line and never skips pending engine bytes (review fix)", async () => {
    const dir = makeDir();
    // A partial line (no newline yet), a pause long enough for several tailer
    // drains, then the rest of the line. The pause must comfortably outlast
    // the marker window below even under workspace-parallel load (a 3 s
    // pause flaked there — the line closed before the marker landed).
    const start = script(dir, "start.sh", "printf 'partial'; sleep 10; echo ' done'; sleep 60");
    const stop = script(dir, "stop.sh", "true");
    const result = await h.driver.start(ID, RUN, start, stop, {}, null);
    expect(result.ok).toBe(true);
    const logFile = join(h.dir, "setup-logs", `${ID}-${RUN}.log`);
    await waitFor(() => readFileSync(logFile, "utf8").includes("partial"));
    await new Promise((r) => setTimeout(r, 600)); // let the tailer drain the partial bytes

    // A durable marker lands while the engine line is still open.
    h.driver.pushSetupLog(ID, "driver: test marker");
    const text = readFileSync(logFile, "utf8");
    // …it never glues onto the partial engine bytes.
    expect(text).toContain("partial\ndriver: test marker\n");
    expect(h.logs.filter((l) => l.line === "driver: test marker").length).toBe(1);

    // The engine's bytes were not skipped: the rest of the line still lands.
    await waitFor(() => h.logs.some((l) => l.line.includes("partial done")), 15_000);
    await h.driver.stop(ID, 1000).catch(() => {});
  }, 15_000);

  it("falls back to killing the process group when the stop script fails", async () => {
    const dir = makeDir();
    const start = script(dir, "start.sh", "sleep 60");
    const stop = script(dir, "stop.sh", "exit 3");
    await h.driver.start(ID, RUN, start, stop, {}, null);
    const stopped = await h.driver.stop(ID, 1000);
    expect(stopped.ok).toBe(false);
    expect(stopped.error).toContain("exited with code 3");
    await waitFor(() => h.events.some((e) => e.state === "stopped"));
  });

  it("refuses double starts and stopping an unknown setup", async () => {
    const dir = makeDir();
    const start = script(dir, "start.sh", "sleep 60");
    const stop = script(dir, "stop.sh", "true");
    const first = await h.driver.start(ID, RUN, start, stop, {}, null);
    expect(first.ok).toBe(true);
    const second = await h.driver.start(ID, UUID3, start, stop, {}, null);
    expect(second.ok).toBe(false);
    expect(second.error).toContain("already running");
    const unknown = await h.driver.stop(UUID3, 1000);
    expect(unknown.ok).toBe(false);
    await h.driver.stop(ID, 1000);
  });

  it("re-attaches to a live driver from the persisted state and drops dead ones", async () => {
    const dir = makeDir();
    const start = script(dir, "start.sh", "sleep 60");
    const stop = script(dir, "stop.sh", "true");
    const events: RecordedEvent[] = [];
    const driver = new SetupDriver({
    scope: noScope,
      stateDir: dir,
      modelctlPath: "/nonexistent",
      events: {
        onEvent: (setupId, event) => events.push({ setupId, ...event }),
        onLog: () => {},
      },
      log: () => {},
    });
    driver.init();
    const result = await driver.start(ID, RUN, start, stop, {}, null);
    expect(result.ok).toBe(true);

    const stateFile = join(dir, "setups.json");
    expect(existsSync(stateFile)).toBe(true);
    const persisted = JSON.parse(readFileSync(stateFile, "utf8")) as Array<{ setupId: string; pgid: number | null }>;
    expect(persisted).toHaveLength(1);
    expect(persisted[0]!.pgid).not.toBeNull();

    // A fresh agent process re-attaches: alive → running.
    const events2: RecordedEvent[] = [];
    const driver2 = new SetupDriver({
    scope: noScope,
      stateDir: dir,
      modelctlPath: "/nonexistent",
      events: { onEvent: (setupId, event) => events2.push({ setupId, ...event }), onLog: () => {} },
      log: () => {},
    });
    driver2.init();
    expect(events2.some((e) => e.setupId === ID && e.state === "running")).toBe(true);

    await driver.stop(ID, 1000);
    await driver2.stop(ID, 1000).catch(() => {});

    // Dead pgid in the state file → reported stopped, record dropped.
    const deadDir = makeDir();
    mkdirSync(deadDir, { recursive: true });
    writeFileSync(join(deadDir, "setups.json"), JSON.stringify([{ setupId: ID, runId: RUN, scriptStart: "x", scriptStop: "y", env: {}, pid: 999999, pgid: 999999, startedAt: 0, logPath: "x" }]));
    const events3: RecordedEvent[] = [];
    const driver3 = new SetupDriver({
    scope: noScope,
      stateDir: deadDir,
      modelctlPath: "/nonexistent",
      events: { onEvent: (setupId, event) => events3.push({ setupId, ...event }), onLog: () => {} },
      log: () => {},
    });
    driver3.init();
    expect(events3.some((e) => e.setupId === ID && e.state === "stopped")).toBe(true);
  });

  it("resumes engine log capture after an agent restart with monotonic seq (IR-149)", async () => {
    const dir = makeDir();
    // The engine writes beats for ~6 s — long enough to outlive the simulated
    // restart and keep producing output the re-attached driver can tail.
    const start = script(dir, "start.sh", "for i in $(seq 1 20); do echo beat-$i; sleep 0.3; done; sleep 60");
    const stop = script(dir, "stop.sh", "true");
    const events1: RecordedEvent[] = [];
    const logs1: RecordedLog[] = [];
    const driver1 = new SetupDriver({
    scope: noScope,
      stateDir: dir,
      modelctlPath: "/nonexistent",
      events: { onEvent: (setupId, event) => events1.push({ setupId, ...event }), onLog: (s, seq, line, ts) => logs1.push({ setupId: s, seq, line, ts }) },
      log: () => {},
    });
    driver1.init();
    const result = await driver1.start(ID, RUN, start, stop, {}, null);
    expect(result.ok).toBe(true);
    // Output flows through the inherited-fd file + tailer, not the old pipe.
    await waitFor(() => logs1.some((l) => l.line.includes("beat-1")));
    const firstSeq = logs1.find((l) => l.line.includes("beat-1"))!.seq;

    // Simulated agent restart: a fresh driver over the same state dir re-attaches.
    const logs2: RecordedLog[] = [];
    const driver2 = new SetupDriver({
    scope: noScope,
      stateDir: dir,
      modelctlPath: "/nonexistent",
      events: { onEvent: () => {}, onLog: (s, seq, line, ts) => logs2.push({ setupId: s, seq, line, ts }) },
      log: () => {},
    });
    driver2.init();
    // New engine output (written while/after the re-attach) reaches the ring.
    await waitFor(() => logs2.some((l) => l.line.startsWith("beat-")));
    await waitFor(() => logs2.filter((l) => l.line.startsWith("beat-")).length >= 2);
    const beats = logs2.filter((l) => l.line.startsWith("beat-"));
    // Seq keeps counting where the old process left off — never rewinds.
    expect(beats[0]!.seq).toBeGreaterThan(firstSeq);
    expect(beats[1]!.seq).toBeGreaterThan(beats[0]!.seq);

    await driver1.stop(ID, 1000).catch(() => {});
    await driver2.stop(ID, 1000).catch(() => {});
  });

  it("logs the start attempt and failure reason into the ring (IR-150)", async () => {
    const dir = makeDir();
    // A plain start (no cache user, no capture) emits the marker line before
    // the engine prints anything.
    const start = script(dir, "start.sh", "sleep 60");
    const stop = script(dir, "stop.sh", "true");
    await h.driver.start(ID, RUN, start, stop, {}, null);
    expect(h.logs.some((l) => l.line === `driver: starting ${start}`)).toBe(true);
    await h.driver.stop(ID, 1000);

    // A pre-spawn MODEL_PATH failure emits the failure line with the reason,
    // returns the error, and never reports the run as running (the hub's
    // failed setup-state fires exactly once off the nack ack — covered in
    // the server suite).
    const failing = script(dir, "modelctl-fail", "exit 1");
    const h2 = makeHarness(failing);
    const refusal = await h2.driver.start(ID, RUN, start, stop, {}, "GLM-5.3-Flash-EXL3");
    expect(refusal.ok).toBe(false);
    expect(refusal.error).toContain("MODEL_PATH resolution failed");
    expect(h2.logs.some((l) => l.line === `driver: starting ${start}`)).toBe(true);
    expect(h2.logs.some((l) => l.line.startsWith("driver: start failed: MODEL_PATH resolution failed"))).toBe(true);
    expect(h2.events.some((e) => e.state === "running")).toBe(false);
  });

  it("resolves MODEL_PATH via modelctl path --local and fails the start when it errors", async () => {
    const dir = makeDir();
    const modelctl = script(dir, "modelctl", 'echo "/hf/models--GLM-5.3-Flash-EXL3/snapshots/abc"; # args: ');
    const h2 = makeHarness(modelctl);
    const start = script(dir, "start.sh", 'echo "MODEL_PATH=$MODEL_PATH"; sleep 60');
    const stop = script(dir, "stop.sh", "true");
    const result = await h2.driver.start(ID, RUN, start, stop, {}, "GLM-5.3-Flash-EXL3");
    expect(result.ok).toBe(true);
    await waitFor(() => h2.logs.some((l) => l.line.includes("MODEL_PATH=/hf/models--GLM-5.3-Flash-EXL3/snapshots/abc")));
    await h2.driver.stop(ID, 1000);

    const failing = script(dir, "modelctl-fail", "exit 1");
    const h3 = makeHarness(failing);
    const refusal = await h3.driver.start(ID, RUN, start, stop, {}, "GLM-5.3-Flash-EXL3");
    expect(refusal.ok).toBe(false);
    expect(refusal.error).toContain("MODEL_PATH resolution failed");
  });

  it("refuses MODEL_PATH starts with the cache-user reason when the wrap cannot build (IR-120)", async () => {
    const dir = makeDir();
    const start = script(dir, "start.sh", "sleep 30");
    const stop = script(dir, "stop.sh", "true");
    const driver = new SetupDriver({
    scope: noScope,
      stateDir: dir,
      modelctlPath: "/nonexistent-modelctl",
      cacheUser: () => "operator",
      agentUser: "root",
      resolveLocalUser: () => null,
      resolveCacheHome: () => "/home/operator",
      events: { onEvent: () => {}, onLog: () => {} },
    });
    driver.init();
    const refusal = await driver.start(ID, RUN, start, stop, {}, "GLM-5.3-Flash-EXL3");
    expect(refusal.ok).toBe(false);
    expect(refusal.error).toContain("MODEL_PATH resolution failed");
    expect(refusal.error).toContain(`no modelctl for cache user "operator"`);
  });

  it("builds the runuser wrap argv for a cache user and passes unwrapped scripts through (IRI-045)", () => {
    expect(serveSpawnArgv("/opt/serve/start.sh", { user: "operator", home: "/home/operator" }, "/usr/bin:/bin")).toEqual([
      "runuser",
      "-u",
      "operator",
      "--",
      "env",
      "-u",
      "XDG_STATE_HOME",
      "-u",
      "HF_HOME",
      "-u",
      "HF_HUB_CACHE",
      "HOME=/home/operator",
      "PATH=/usr/bin:/bin",
      "USER=operator",
      "LOGNAME=operator",
      "/opt/serve/start.sh",
    ]);
    expect(serveSpawnArgv("/opt/serve/start.sh", null, undefined)).toEqual(["/opt/serve/start.sh"]);
    // No ambient PATH → systemd's default (the agent unit sets none itself).
    expect(serveSpawnArgv("/s.sh", { user: "u", home: "/h" }, undefined)).toContain(
      "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    );
  });

  it("appends script arguments as separate argv entries, wrapped or not (IRI-184)", () => {
    expect(serveSpawnArgv("/r/service.sh", null, undefined, ["start", "two words", "$(id)"])).toEqual([
      "/r/service.sh",
      "start",
      "two words",
      "$(id)",
    ]);
    const wrapped = serveSpawnArgv("/r/service.sh", { user: "operator", home: "/home/operator" }, "/usr/bin", ["start", "; rm -rf /"]);
    // The arguments ride after the script, inside the runuser wrap, verbatim.
    expect(wrapped.slice(0, 4)).toEqual(["runuser", "-u", "operator", "--"]);
    expect(wrapped.slice(-3)).toEqual(["/r/service.sh", "start", "; rm -rf /"]);
    expect(describeCommand("/r/service.sh", ["start", "two words"])).toBe('/r/service.sh start "two words"');
    expect(describeCommand("/r/start.sh")).toBe("/r/start.sh");
  });

  it("runs one script with start/stop arguments and never expands them (IRI-184)", async () => {
    const dir = makeDir();
    const seen = join(dir, "argv.log");
    // One script for both commands, like `engine/server/service.sh start|stop`.
    const service = script(
      dir,
      "service.sh",
      `printf '%s|' "$#" "$@" >> "${seen}"; printf '\\n' >> "${seen}"; if [ "$1" = start ]; then echo engine up; sleep 60; fi`,
    );
    const result = await h.driver.start(ID, RUN, service, service, {}, null, null, {
      start: ["start", "two words", "$(touch pwned)", "*"],
      stop: ["stop", "--now"],
    });
    expect(result.ok).toBe(true);
    await waitFor(() => h.logs.some((l) => l.line.includes("engine up")));
    expect(h.logs.some((l) => l.line.includes('service.sh start "two words"'))).toBe(true);

    const stopped = await h.driver.stop(ID, 5000);
    expect(stopped.ok).toBe(true);
    const lines = readFileSync(seen, "utf8").trim().split("\n");
    expect(lines[0]).toBe("4|start|two words|$(touch pwned)|*|");
    expect(lines[1]).toBe("2|stop|--now|");
    expect(existsSync(join(dir, "pwned"))).toBe(false);
  });

  it("hands custom variables to both scripts verbatim (IR-370)", async () => {
    const dir = makeDir();
    const seen = join(dir, "env.log");
    const value = "a b \"c\" 'd' x=y $HOME; touch pwned";
    const start = script(dir, "start.sh", `printf 'start|%s|%s\\n' "$DS_FEATURE" "\${EMPTY-UNSET}" >> "${seen}"; echo engine up; sleep 60`);
    const stop = script(dir, "stop.sh", `printf 'stop|%s|%s\\n' "$DS_FEATURE" "\${EMPTY-UNSET}" >> "${seen}"`);
    expect((await h.driver.start(ID, RUN, start, stop, { DS_FEATURE: value, EMPTY: "" }, null)).ok).toBe(true);
    await waitFor(() => h.logs.some((l) => l.line.includes("engine up")));
    expect((await h.driver.stop(ID, 5000)).ok).toBe(true);
    expect(readFileSync(seen, "utf8").trim().split("\n")).toEqual([`start|${value}|`, `stop|${value}|`]);
  });

  it("adopts an engine started outside Irori: no spawn, its listener recorded, Stop runs the stop script (IRI-191)", async () => {
    const { driver, dir } = makeHarness();
    const stopped = join(dir, "stopped");
    const stop = script(dir, "stop.sh", `touch "${stopped}"`);
    const start = script(dir, "start.sh", `exit 0`);
    const listener = { pid: 999_999, startTime: 1, inode: 5, scope: null, container: null, predatesAgent: false };
    // A missing stop script refuses.
    expect(driver.adopt(ID, RUN, start, "/nonexistent/stop.sh", {}, { start: [], stop: [] }, 8081, listener).ok).toBe(false);
    expect(driver.adopt(ID, RUN, start, stop, {}, { start: [], stop: [] }, 8081, listener)).toEqual({ ok: true, error: null });
    expect(driver.provenanceRecords()).toEqual([expect.objectContaining({ setupId: ID, servePort: 8081, listener })]);
    expect(driver.ring(ID).some((e) => e.line.includes("adopted the engine on :8081"))).toBe(true);
    // Stop runs the setup's stop script and drops the record.
    expect((await driver.stop(ID, 5000)).ok).toBe(true);
    expect(existsSync(stopped)).toBe(true);
    expect(driver.provenanceRecords()).toEqual([]);
  });

  it("restores a dead-group record whose recorded listener still runs after an agent restart (review F1)", async () => {
    const dir = makeDir();
    const stopped = join(dir, "stopped");
    const stop = script(dir, "stop.sh", `touch "${stopped}"`);
    const start = script(dir, "start.sh", `exit 0`);
    const listener = { pid: 999_998, startTime: 4242, inode: 5, scope: null, container: null, predatesAgent: false };
    const statFor = (startTime: number) => `999998 (vllm) S ${Array.from({ length: 18 }, () => "0").join(" ")} ${startTime} 0 0`;
    const procFiles = new Map<string, string>([["/proc/999998/stat", statFor(4242)]]);
    const procFs = { readFile: (p: string) => procFiles.get(p) ?? null, readdir: () => [], readlink: () => null };
    const events: string[] = [];
    const mk = (): SetupDriver => {
      const driver = new SetupDriver({
        scope: noScope,
        stateDir: dir,
        modelctlPath: "/nonexistent-modelctl",
        events: { onEvent: (id, e) => events.push(`${id}:${e.state}`), onLog: () => {} },
        procFs,
        log: () => {},
      });
      return driver;
    };
    const first = mk();
    await first.init();
    expect(first.adopt(ID, RUN, start, stop, {}, { start: [], stop: [] }, 8081, listener).ok).toBe(true);

    // Agent restart: no live group, no scope — the recorded listener lives.
    const second = mk();
    await second.init();
    expect(second.provenanceRecords()).toEqual([expect.objectContaining({ setupId: ID, servePort: 8081, listener })]);
    // No false "running" driver claim on restore.
    expect(events.filter((e) => e.endsWith(":running"))).toEqual([]);
    // Stop still runs the setup's stop script.
    expect((await second.stop(ID, 5000)).ok).toBe(true);
    expect(existsSync(stopped)).toBe(true);

    // A recycled pid (different start time) is not the recorded process.
    const third = mk();
    await third.init();
    expect(third.adopt(ID, RUN, start, stop, {}, { start: [], stop: [] }, 8081, listener).ok).toBe(true);
    procFiles.set("/proc/999998/stat", statFor(9999));
    const fourth = mk();
    await fourth.init();
    expect(fourth.provenanceRecords()).toEqual([]);
    expect(events).toContain(`${ID}:stopped`);
  });

  it("keeps the serving port and the recorded listener across an agent restart (IRI-189)", async () => {
    const dir = makeDir();
    const service = script(dir, "service.sh", `if [ "$1" = start ]; then sleep 60; fi`);
    const mk = (): SetupDriver => {
      const driver = new SetupDriver({
        scope: noScope,
        stateDir: dir,
        modelctlPath: "/nonexistent-modelctl",
        events: { onEvent: () => {}, onLog: () => {} },
        log: () => {},
      });
      driver.init();
      return driver;
    };
    const first = mk();
    expect((await first.start(ID, RUN, service, service, {}, null, null, { start: ["start"], stop: ["stop"] }, 8081)).ok).toBe(true);
    expect(first.provenanceRecords()).toEqual([expect.objectContaining({ setupId: ID, servePort: 8081, listener: null })]);
    const listener = { pid: 4242, startTime: 7, inode: 99, scope: null, container: "abc123def456", predatesAgent: false };
    first.recordListener(ID, listener);
    // A recordListener for a setup with no record is a no-op.
    first.recordListener(UUID3, listener);
    const second = mk();
    expect(second.provenanceRecords()).toEqual([expect.objectContaining({ setupId: ID, servePort: 8081, listener })]);
    expect((await second.stop(ID, 5000)).ok).toBe(true);
  });

  it("a restarted agent stops a run with its recorded stop arguments; older records read as none (IRI-184)", async () => {
    const dir = makeDir();
    const seen = join(dir, "argv.log");
    const service = script(dir, "service.sh", `printf '%s|' "$#" "$@" >> "${seen}"; printf '\\n' >> "${seen}"; if [ "$1" = start ]; then sleep 60; fi`);
    const mk = (): SetupDriver => {
      const driver = new SetupDriver({
        scope: noScope,
        stateDir: dir,
        modelctlPath: "/nonexistent-modelctl",
        events: { onEvent: () => {}, onLog: () => {} },
        log: () => {},
      });
      driver.init();
      return driver;
    };
    const first = mk();
    expect((await first.start(ID, RUN, service, service, {}, null, null, { start: ["start"], stop: ["stop", "x y"] })).ok).toBe(true);
    await waitFor(() => existsSync(seen));
    // A second driver over the same state dir = the agent after a restart.
    const second = mk();
    expect((await second.stop(ID, 5000)).ok).toBe(true);
    expect(readFileSync(seen, "utf8").trim().split("\n")[1]).toBe("2|stop|x y|");

    // A record persisted before IRI-184 has no argument fields at all.
    const third = mk();
    expect((await third.start(UUID3, RUN, service, service, {}, null, null, { start: ["start"], stop: ["stop"] })).ok).toBe(true);
    const stateFile = "setups.json";
    const records = JSON.parse(readFileSync(join(dir, stateFile), "utf8")) as Array<Record<string, unknown>>;
    for (const record of records) {
      delete record.scriptStartArgs;
      delete record.scriptStopArgs;
    }
    writeFileSync(join(dir, stateFile), JSON.stringify(records));
    const fourth = mk();
    expect((await fourth.stop(UUID3, 5000)).ok).toBe(true);
    const lines = readFileSync(seen, "utf8").trim().split("\n");
    expect(lines[lines.length - 1]).toBe("0|");
  });

  it("skips the wrap when the cache user getter returns null (IRI-045)", async () => {
    const dir = makeDir();
    const start = script(dir, "start.sh", 'echo "ran HOME=$HOME"; sleep 60');
    const stop = script(dir, "stop.sh", "true");
    const logs: RecordedLog[] = [];
    const driver = new SetupDriver({
    scope: noScope,
      stateDir: dir,
      modelctlPath: "/nonexistent-modelctl",
      cacheUser: () => null, // hub without the node setting (IR-101 default)
      agentUser: "root",
      resolveCacheHome: () => {
        throw new Error("must not resolve a home when there is no cache user");
      },
      events: { onEvent: () => {}, onLog: (s, seq, line, ts) => logs.push({ setupId: s, seq, line, ts }) },
    });
    driver.init();
    const result = await driver.start(ID, RUN, start, stop, {}, null);
    expect(result.ok).toBe(true);
    await waitFor(() => logs.some((l) => l.line.includes("ran HOME=")));
    expect(logs.some((l) => l.line.includes("serving as cache user"))).toBe(false);
    await driver.stop(ID, 1000);
  });

  it("refuses to start when the configured cache user has no passwd entry (IRI-045)", async () => {
    const dir = makeDir();
    const start = script(dir, "start.sh", "sleep 30");
    const stop = script(dir, "stop.sh", "true");
    const driver = new SetupDriver({
    scope: noScope,
      stateDir: dir,
      modelctlPath: "/nonexistent-modelctl",
      cacheUser: () => "ghost",
      agentUser: "root",
      resolveCacheHome: () => null,
      events: { onEvent: () => {}, onLog: () => {} },
    });
    driver.init();
    const refusal = await driver.start(ID, RUN, start, stop, {}, null);
    expect(refusal.ok).toBe(false);
    expect(refusal.error).toContain(`no passwd entry for cache user "ghost"`);
    // Refusal happens before anything binds or persists.
    expect(existsSync(join(dir, "setups.json"))).toBe(false);
  });

  it("runs the start and stop scripts as the cache user through the wrap (IRI-045)", async () => {
    const dir = makeDir();
    // A faithful test double for runuser (there is no setuid tool tests may
    // call on macOS/CI): applies the env modifications, then execs.
    const bin = makeDir();
    const fakeRunuser = join(bin, "runuser");
    writeFileSync(
      fakeRunuser,
      [
        "#!/bin/bash",
        "# test double: runuser -u USER -- env [-u NAME]... [K=V]... CMD...",
        "[ \"$1\" = \"-u\" ] && shift 2",
        "[ \"$1\" = \"--\" ] && shift",
        "[ \"$1\" = \"env\" ] && shift",
        "while [ \"$1\" = \"-u\" ]; do unset \"$2\"; shift 2; done",
        'while [ $# -gt 0 ] && [ "${1#*=}" != "$1" ]; do export "$1"; shift; done',
        'exec "$@"',
      ].join("\n"),
    );
    chmodSync(fakeRunuser, 0o755);

    const oldPath = process.env.PATH;
    const oldHfHome = process.env.HF_HOME;
    process.env.PATH = `${bin}:${oldPath ?? ""}`;
    process.env.HF_HOME = "/root/.cache/huggingface"; // must be scrubbed for the wrapped child
    const events: RecordedEvent[] = [];
    const logs: RecordedLog[] = [];
    try {
      const start = script(dir, "start.sh", 'echo "start HOME=$HOME USER=$USER LOGNAME=$LOGNAME"; echo "HF_HOME=${HF_HOME-UNSET}"; echo "start FLAG=[$DS_FEATURE]"; sleep 60');
      const stop = script(dir, "stop.sh", 'echo "stop HOME=$HOME USER=$USER"; echo "stop FLAG=[$DS_FEATURE]"');
      const driver = new SetupDriver({
    scope: noScope,
        stateDir: dir,
        modelctlPath: "/nonexistent-modelctl",
        cacheUser: () => "operator",
        agentUser: "root",
        resolveCacheHome: () => "/home/operator",
        events: { onEvent: (setupId, event) => events.push({ setupId, ...event }), onLog: (s, seq, line, ts) => logs.push({ setupId: s, seq, line, ts }) },
      });
      driver.init();
      const result = await driver.start(ID, RUN, start, stop, { DS_FEATURE: "a $HOME; b" }, null);
      expect(result.ok).toBe(true);
      expect(logs.some((l) => l.line.includes("driver: serving as cache user operator (HOME=/home/operator)"))).toBe(true);
      await waitFor(() => logs.some((l) => l.line.includes("start HOME=/home/operator USER=operator LOGNAME=operator")));
      // The root agent's HF_HOME must not leak into the wrapped engine.
      expect(logs.some((l) => l.line.includes("HF_HOME=UNSET"))).toBe(true);
      // The run context persists so a stop after an agent restart keeps it.
      const persisted = JSON.parse(readFileSync(join(dir, "setups.json"), "utf8")) as Array<{ runUser: string | null }>;
      expect(persisted[0]!.runUser).toBe("operator");

      const stopped = await driver.stop(ID, 2000);
      expect(stopped.ok).toBe(true);
      await waitFor(() => events.some((e) => e.state === "stopped"));
      expect(logs.some((l) => l.line.includes("stop HOME=/home/operator USER=operator"))).toBe(true);
      // IR-370: a custom variable crosses the wrap into both scripts.
      for (const phase of ["start", "stop"]) expect(logs.some((l) => l.line.includes(`${phase} FLAG=[a $HOME; b]`))).toBe(true);
    } finally {
      if (oldPath !== undefined) process.env.PATH = oldPath;
      else delete process.env.PATH;
      if (oldHfHome !== undefined) process.env.HF_HOME = oldHfHome;
      else delete process.env.HF_HOME;
    }
  });

  it("injects a HOME fallback for unwrapped starts when the agent env has none (IRI-045)", async () => {
    const dir = makeDir();
    const start = script(dir, "start.sh", 'echo "HOME=$HOME"; sleep 60');
    const stop = script(dir, "stop.sh", "true");
    const oldHome = process.env.HOME;
    delete process.env.HOME; // the systemd agent unit ships no HOME
    try {
      const expected = homedir();
      const result = await h.driver.start(ID, RUN, start, stop, {}, null);
      expect(result.ok).toBe(true);
      await waitFor(() => h.logs.some((l) => l.line === `HOME=${expected}`));
      // Persisted on the record so the stop script inherits it too.
      const persisted = JSON.parse(readFileSync(join(h.dir, "setups.json"), "utf8")) as Array<{ env: Record<string, string> }>;
      expect(persisted[0]!.env.HOME).toBe(expected);
    } finally {
      if (oldHome !== undefined) process.env.HOME = oldHome;
    }
    await h.driver.stop(ID, 1000);
  });
});

/** Tests run on non-systemd semantics regardless of host (CI is Linux): the
 *  ADR-0017 scope wrap is exercised hermetically in setups-scope.test.ts. */
const noScope: ScopeSurface = {
  available: () => false,
  unitName: () => {
    throw new Error("no scope in this harness");
  },
  argv: (_unit, argv) => argv,
  isActive: async () => false,
  stop: async () => {},
};
