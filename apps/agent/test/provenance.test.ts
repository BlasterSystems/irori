import { describe, expect, it } from "vitest";
import { llmPortSnapshotSchema, type EngineListener, type LlmPortSnapshot } from "@irori/core";
import {
  adoptTarget,
  decideOrigin,
  ListenerResolver,
  listenInodes,
  modelFromArgv,
  processStartTime,
  withProvenance,
  type ProcFs,
  type ProvenanceRecord,
} from "../src/provenance.js";

/** A fixture procfs: files, directory listings and fd symlinks. */
function fakeProc(): ProcFs & { files: Map<string, string>; links: Map<string, string>; scans: number } {
  const files = new Map<string, string>([["/proc/stat", "cpu 1 2 3\nbtime 1000\nprocesses 5\n"]]);
  const links = new Map<string, string>();
  const fs = {
    files,
    links,
    scans: 0,
    readFile: (p: string) => files.get(p) ?? null,
    readdir(p: string): string[] {
      if (p === "/proc") {
        fs.scans += 1;
        const pids = new Set<string>();
        for (const k of [...files.keys(), ...links.keys()]) {
          const m = /^\/proc\/(\d+)\//.exec(k);
          if (m) pids.add(m[1]!);
        }
        return [...pids, "net", "self"];
      }
      const m = /^\/proc\/(\d+)\/fd$/.exec(p);
      if (m) return [...links.keys()].filter((k) => k.startsWith(`${p}/`)).map((k) => k.slice(p.length + 1));
      return [];
    },
    readlink: (p: string) => links.get(p) ?? null,
  };
  return fs;
}

const TCP_HEADER = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
/** One /proc/net/tcp row; port in decimal, state hex. */
const tcpRow = (port: number, inode: number, st = "0A") =>
  `   0: 00000000:${port.toString(16).toUpperCase().padStart(4, "0")} 00000000:0000 ${st} 00000000:00000000 00:00000000 00000000     0        0 ${inode} 1 0000000000000000 100 0 0 10 0\n`;

/** Registers a process: stat (with a hostile comm), cgroup, argv and an fd. */
function addProcess(
  fs: ReturnType<typeof fakeProc>,
  pid: number,
  o: { startTime: number; inode: number; cgroup?: string; argv?: string[] },
): void {
  const fields = Array.from({ length: 50 }, (_, i) => String(i + 3));
  fields[19] = String(o.startTime); // field 22
  fs.files.set(`/proc/${pid}/stat`, `${pid} (weird ) name) ${fields.join(" ")}`);
  fs.files.set(`/proc/${pid}/cgroup`, o.cgroup ?? "0::/user.slice/user-1000.slice/session-3.scope\n");
  fs.files.set(`/proc/${pid}/cmdline`, `${(o.argv ?? ["engine"]).join("\0")}\0`);
  fs.links.set(`/proc/${pid}/fd/3`, `socket:[${o.inode}]`);
  fs.links.set(`/proc/${pid}/fd/1`, "/dev/null");
}

const snap = (port: number, o: Partial<LlmPortSnapshot> = {}): LlmPortSnapshot =>
  llmPortSnapshotSchema.parse({ port, host: "127.0.0.1", backend: "vllm", detected: true, model: null, probedAtMs: 1, ...o });

const record = (o: Partial<ProvenanceRecord> & { setupId: string }): ProvenanceRecord => ({
  startedTicks: 1_000,
  scriptExitedTicks: null,
  servePort: 8081,
  proxyPort: null,
  enginePort: null,
  scopeUnit: null,
  startedAt: 1_000_000,
  listener: null,
  ...o,
});

describe("procfs readers (IRI-189)", () => {
  it("reads LISTEN sockets only, from tcp and tcp6", () => {
    const fs = fakeProc();
    fs.files.set("/proc/net/tcp", TCP_HEADER + tcpRow(8081, 111) + tcpRow(9000, 222, "01"));
    fs.files.set("/proc/net/tcp6", TCP_HEADER + tcpRow(8082, 333));
    const map = listenInodes(fs);
    expect([...map]).toEqual([
      [8081, 111],
      [8082, 333],
    ]);
  });

  it("parses the start time past a comm with spaces and parentheses", () => {
    const fs = fakeProc();
    addProcess(fs, 42, { startTime: 987654, inode: 1 });
    expect(processStartTime(fs, 42)).toBe(987654);
  });
});

describe("ListenerResolver (IRI-189)", () => {
  it("resolves pid, start time, scope and container; scans fds only when the inode changes", () => {
    let now = 5_000;
    const fs = fakeProc();
    fs.files.set("/proc/net/tcp", TCP_HEADER + tcpRow(8081, 111));
    addProcess(fs, 900, { startTime: 7700, inode: 111, cgroup: "0::/system.slice/irori-setup-abcd1234-9f0e.scope\n" });
    addProcess(fs, 901, { startTime: 7800, inode: 111 }); // a forked worker sharing the socket
    const resolver = new ListenerResolver(fs, "/proc", () => now);
    resolver.refresh();
    const first = resolver.resolve(8081)!;
    expect(first.listener).toEqual({ pid: 900, startTime: 7700, inode: 111, scope: "irori-setup-abcd1234-9f0e", container: null, predatesAgent: false });
    expect(first.originTicks).toBe(7700);
    const scans = fs.scans;
    resolver.refresh();
    resolver.resolve(8081);
    expect(fs.scans).toBe(scans); // cached: no fd scan

    // A new listener binds the port: new inode → rescan.
    fs.files.set("/proc/net/tcp", TCP_HEADER + tcpRow(8081, 555));
    addProcess(fs, 1200, { startTime: 9900, inode: 555, cgroup: "0::/system.slice/docker-0123456789abcdef0123.scope\n" });
    resolver.refresh();
    // Inside a container, the engine's start is the container's first process
    // (an entrypoint that downloads weights before the server binds).
    addProcess(fs, 1100, { startTime: 9000, inode: 0, cgroup: "0::/system.slice/docker-0123456789abcdef0123.scope\n" });
    resolver.refresh();
    const contained = resolver.resolve(8081)!;
    expect(contained.listener).toMatchObject({ pid: 1200, container: "0123456789abcdef0123", scope: null });
    expect(contained.originTicks).toBe(9000);
    // One fd scan + one container scan — both only because the inode changed.
    expect(fs.scans).toBe(scans + 2);

    // An owner the scan cannot find is retried only every 30 s (review F11).
    fs.files.set("/proc/net/tcp", TCP_HEADER + tcpRow(8081, 777));
    resolver.refresh();
    expect(resolver.resolve(8081)).toBeNull();
    const afterMiss = fs.scans;
    now += 10_000;
    expect(resolver.resolve(8081)).toBeNull();
    expect(fs.scans).toBe(afterMiss);
    now += 30_000;
    resolver.resolve(8081);
    expect(fs.scans).toBe(afterMiss + 1);

    // Nothing listens: null.
    fs.files.set("/proc/net/tcp", TCP_HEADER);
    resolver.refresh();
    expect(resolver.resolve(8081)).toBeNull();
  });

  it("prefers the socket the probe reaches (loopback or wildcard) over another bind address", () => {
    const fs = fakeProc();
    const row = (addr: string, port: number, inode: number) =>
      `   0: ${addr}:${port.toString(16).toUpperCase().padStart(4, "0")} 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 ${inode} 1 0 100 0 0 10 0\n`;
    fs.files.set("/proc/net/tcp", TCP_HEADER + row("050A000A", 8081, 1) + row("0100007F", 8081, 2));
    expect(listenInodes(fs).get(8081)).toBe(2);
  });
});

describe("decideOrigin (IRI-189)", () => {
  const listener: EngineListener = { pid: 900, startTime: 77, inode: 111, scope: null, container: null, predatesAgent: false };
  const at = (originTicks: number, l: EngineListener = listener) => ({ listener: l, originTicks });
  const STARTED = 100_000; // boot ticks

  it("a listener in a setup's scope unit is that setup's (proof)", () => {
    const v = decideOrigin(8081, at(0, { ...listener, scope: "irori-setup-aa-bb" }), [record({ setupId: "s1", scopeUnit: "irori-setup-aa-bb" })], 1);
    expect(v).toEqual({ origin: "irori", setupId: "s1", recordFor: null });
  });

  it("the agent's own capture proxy is the proxied setup's", () => {
    const v = decideOrigin(8081, at(0, { ...listener, pid: 1 }), [record({ setupId: "s1", proxyPort: 8081 })], 1);
    expect(v).toMatchObject({ origin: "irori", setupId: "s1" });
  });

  it("records an engine that started during the start, then recognises exactly that process", () => {
    const fresh = decideOrigin(8081, at(STARTED + 50), [record({ setupId: "s1", startedTicks: STARTED })], 1);
    expect(fresh).toEqual({ origin: "irori", setupId: "s1", recordFor: "s1" });
    // However long it then takes to load and answer.
    const slow = decideOrigin(8081, at(STARTED + 50), [record({ setupId: "s1", startedTicks: STARTED, scriptExitedTicks: STARTED + 100 })], 1);
    expect(slow.origin).toBe("irori");
    const known = decideOrigin(8081, at(STARTED + 50), [record({ setupId: "s1", startedTicks: STARTED, listener })], 1);
    expect(known).toEqual({ origin: "irori", setupId: "s1", recordFor: null });
  });

  it("an engine started before the start, or after a daemonizing script exited, is external", () => {
    expect(decideOrigin(8081, at(STARTED - 6_000), [record({ setupId: "s1", startedTicks: STARTED })], 1).origin).toBe("external");
    const r = record({ setupId: "s1", startedTicks: STARTED, scriptExitedTicks: STARTED + 300 });
    expect(decideOrigin(8081, at(STARTED + 30_000), [r], 1).origin).toBe("external");
    // A record from before this change (no tick stamp) never claims a listener.
    expect(decideOrigin(8081, at(STARTED + 50), [record({ setupId: "s1", startedTicks: null })], 1).origin).toBe("external");
  });

  it("`docker exec -d` into a long-running container: the listener's own start counts (review D2)", () => {
    const execd = { ...listener, container: "abcdef123456" };
    // Container started long before; the exec'd server started during the start.
    const v = decideOrigin(8081, { listener: { ...execd, startTime: STARTED + 50 }, originTicks: 10 }, [record({ setupId: "s1", startedTicks: STARTED })], 1);
    expect(v).toEqual({ origin: "irori", setupId: "s1", recordFor: "s1" });
  });

  it("a hand restart — even of the same model — is external; the same container restarting is not", () => {
    const restarted = { ...listener, pid: 950, startTime: 120 };
    expect(decideOrigin(8081, at(STARTED + 9_900, restarted), [record({ setupId: "s1", listener })], 1).origin).toBe("external");
    const inContainer = { ...listener, container: "abcdef123456" };
    const again = { ...restarted, container: "abcdef123456" };
    expect(decideOrigin(8081, at(STARTED + 9_900, again), [record({ setupId: "s1", listener: inContainer })], 1)).toEqual({
      origin: "irori",
      setupId: "s1",
      recordFor: "s1",
    });
  });

  it("no record for the port, or no listener", () => {
    expect(decideOrigin(8081, at(0), [], 1).origin).toBe("external");
    expect(decideOrigin(8081, null, [], 1).origin).toBe("unknown");
  });
});

describe("modelFromArgv (IRI-190)", () => {
  it("reads the served model from common engine command lines", () => {
    expect(modelFromArgv(["/usr/bin/python3", "-m", "vllm.entrypoints.openai.api_server", "--model", "/models/DeepSeek-V4.1-Flash-1017", "--api-key", "sk-x"])).toBe("DeepSeek-V4.1-Flash-1017");
    expect(modelFromArgv(["vllm", "serve", "Qwen/Qwen3-32B", "--port", "8081"])).toBe("Qwen/Qwen3-32B");
    expect(modelFromArgv(["vllm", "serve", "/x/y", "--served-model-name", "glm-5.3", "other"])).toBe("glm-5.3");
    expect(modelFromArgv(["llama-server", "-m", "/m/foo-Q8_0.gguf", "--alias", "foo"])).toBe("foo");
    expect(modelFromArgv(["llama-server", "-m", "/m/foo-Q8_0.gguf"])).toBe("foo-Q8_0.gguf");
    expect(modelFromArgv(["python", "-m", "sglang.launch_server", "--model-path=/root/.cache/huggingface/hub/models--zai--GLM-5.3/snapshots/abc"])).toBe("zai/GLM-5.3");
  });

  it("never mistakes the interpreter's -m module for a model, and returns null when unsure", () => {
    expect(modelFromArgv(["python3", "-m", "vllm.entrypoints.openai.api_server", "--port", "1"])).toBeNull();
    expect(modelFromArgv(["/usr/bin/python3.12", "-u", "-m", "vllm.entrypoints.openai.api_server"])).toBeNull();
    expect(modelFromArgv(["python3", "-X", "dev", "-W", "ignore", "-m", "vllm.entrypoints.openai.api_server"])).toBeNull();
    // A script's own -m after the script path is a model flag.
    expect(modelFromArgv(["python3", "serve.py", "-m", "/m/x.gguf"])).toBe("x.gguf");
    // URLs can carry credentials: never shipped.
    expect(modelFromArgv(["engine", "--model", "https://user:tok@host/models/x"])).toBeNull();
    expect(modelFromArgv(["engine", "--api-key", "sk-secret"])).toBeNull();
    expect(modelFromArgv([])).toBeNull();
    // Process-controlled values are bounded: no huge or control-char ids.
    expect(modelFromArgv(["engine", "--model", "x".repeat(300)])).toBeNull();
    expect(modelFromArgv(["engine", "--model", "bad\nid"])).toBeNull();
  });
});

describe("withProvenance (IRI-189/190)", () => {
  function setup(argv: string[], cgroup?: string) {
    const fs = fakeProc();
    fs.files.set("/proc/net/tcp", TCP_HEADER + tcpRow(8081, 111));
    addProcess(fs, 900, { startTime: 77, inode: 111, argv, ...(cgroup === undefined ? {} : { cgroup }) });
    const resolver = new ListenerResolver(fs, "/proc", () => 2_000_000);
    resolver.refresh();
    const recorded: Array<[string, number]> = [];
    const records: ProvenanceRecord[] = [];
    const driver = {
      provenanceRecords: () => records,
      recordListener: (id: string, l: { pid: number }) => recorded.push([id, l.pid]),
    };
    return { resolver, driver, records, recorded };
  }

  it("a hand-started token-protected engine: external, model from argv, secrets never shipped", () => {
    const { resolver, driver } = setup(["vllm", "serve", "/models/DeepSeek-V4.1-Flash-1017", "--api-key", "sk-very-secret"]);
    const out = withProvenance(snap(8081), resolver, driver, 1);
    expect(out).toMatchObject({ origin: "external", originSetupId: null, model: "DeepSeek-V4.1-Flash-1017" });
    expect(JSON.stringify(out)).not.toContain("sk-very-secret");
    expect(JSON.stringify(out)).not.toContain("--api-key");
    // Round-trips the wire schema.
    expect(llmPortSnapshotSchema.parse(out).origin).toBe("external");
  });

  it("an API-read model wins over argv; an Irori start is recorded when it answers", () => {
    const { resolver, driver, records, recorded } = setup(["vllm", "serve", "/models/other"]);
    // The listener's process started at tick 77; the start began at tick 50.
    records.push(record({ setupId: "s1", startedTicks: 50 }));
    const out = withProvenance(snap(8081, { model: "glm-5.3" }), resolver, driver, 1);
    expect(out).toMatchObject({ origin: "irori", originSetupId: "s1", model: "glm-5.3" });
    expect(recorded).toEqual([["s1", 900]]);
    // Not answering yet: not recorded.
    recorded.length = 0;
    withProvenance(snap(8081, { detected: false }), resolver, driver, 1);
    expect(recorded).toEqual([]);
  });

  it("behind the capture proxy, records the engine on the loopback engine port (review N6)", () => {
    const fs = fakeProc();
    fs.files.set("/proc/net/tcp", TCP_HEADER + tcpRow(8081, 111) + tcpRow(45000, 222));
    addProcess(fs, 1, { startTime: 10, inode: 111 }); // the agent itself (proxy)
    addProcess(fs, 700, { startTime: 60, inode: 222, argv: ["vllm", "serve", "/m/cap-model"] });
    const resolver = new ListenerResolver(fs);
    resolver.refresh();
    const recorded: Array<[string, number]> = [];
    const records = [record({ setupId: "cap", servePort: 8081, proxyPort: 8081, enginePort: 45000 })];
    const driver = { provenanceRecords: () => records, recordListener: (id: string, l: { pid: number }) => recorded.push([id, l.pid]) };
    const out = withProvenance(snap(8081), resolver, driver, 1);
    expect(out).toMatchObject({ origin: "irori", originSetupId: "cap", model: "cap-model" });
    expect(recorded).toEqual([["cap", 700]]);
  });

  it("flags an engine older than the running agent (rollout evidence)", () => {
    const { resolver, driver } = setup(["vllm", "serve", "/models/x"]);
    expect(withProvenance(snap(8081), resolver, driver, 1, 100).listener).toMatchObject({ predatesAgent: true });
    expect(withProvenance(snap(8081), resolver, driver, 1, 50).listener).toMatchObject({ predatesAgent: false });
  });

  it("a hand start inside an old container is younger than the agent (review D1)", () => {
    const fs = fakeProc();
    fs.files.set("/proc/net/tcp", TCP_HEADER + tcpRow(8081, 111));
    const cg = "0::/system.slice/docker-feedfacecafe0000.scope\n";
    addProcess(fs, 10, { startTime: 5, inode: 0, cgroup: cg }); // container's first process, days old
    addProcess(fs, 900, { startTime: 5_000, inode: 111, cgroup: cg, argv: ["vllm", "serve", "/m/x"] }); // started by hand just now
    const resolver = new ListenerResolver(fs);
    resolver.refresh();
    const driver = { provenanceRecords: () => [], recordListener: () => {} };
    // The agent started at tick 1000: the container is older, the server is not.
    expect(withProvenance(snap(8081), resolver, driver, 1, 1_000).listener).toMatchObject({ predatesAgent: false, container: "feedfacecafe0000" });
  });

  it("a remote probe target gets no procfs verdict", () => {
    const { resolver, driver } = setup(["vllm"]);
    expect(withProvenance(snap(8081, { host: "10.0.0.5" }), resolver, driver, 1).origin).toBe("unknown");
  });
});

describe("adoptTarget (IRI-191)", () => {
  it("adopts only the exact process the hub saw", () => {
    const fs = fakeProc();
    fs.files.set("/proc/net/tcp", TCP_HEADER + tcpRow(8081, 111));
    addProcess(fs, 900, { startTime: 77, inode: 111 });
    const resolver = new ListenerResolver(fs);
    expect(adoptTarget(resolver, 8081, { pid: 900, startTime: 77 })).toMatchObject({ ok: true, listener: { pid: 900 } });
    expect(adoptTarget(resolver, 8081, { pid: 900, startTime: 78 })).toMatchObject({ ok: false, error: expect.stringContaining("different process") });
    expect(adoptTarget(resolver, 9999, { pid: 900, startTime: 77 })).toMatchObject({ ok: false, error: expect.stringContaining("nothing listens") });
  });
});
