import { describe, expect, it } from "vitest";
import {
  configUpdateMsgSchema,
  customEnvNameError,
  customEnvValueError,
  engineApiKeySchema,
  envExportsSchema,
  helloMsgSchema,
  MAX_CUSTOM_ENV_VARS,
  MAX_ENGINE_API_KEY_LENGTH,
  MAX_SCRIPT_ARG_LENGTH,
  MAX_SCRIPT_ARGS,
  modelIdMatches,
  parseTransferProgress,
  scriptArgsSchema,
  setupChip,
  setupCreateSchema,
  setupInfoSchema,
  setupPatchSchema,
  setupStartMsgSchema,
  setupTransferSchema,
  transferStageSchema,
  modelIdExact,
  pickPortEngineOwner,
} from "@irori/core";

describe("parseTransferProgress (rsync --info=progress2 over \\r)", () => {
  it("parses the full progress2 chunk", () => {
    expect(parseTransferProgress(" 2,713,533   45%    1.00MB/s    0:00:03")).toEqual({
      bytes: 2713533,
      percent: 45,
      rateBytesPerSec: 1024 * 1024,
      etaSeconds: 3,
    });
  });

  it("parses human-readable sizes and rates", () => {
    const p = parseTransferProgress("2.71G  45%  234.56MB/s  0:03:12");
    expect(p).toEqual({
      bytes: Math.round(2.71 * 1024 ** 3),
      percent: 45,
      rateBytesPerSec: Math.round(234.56 * 1024 ** 2),
      etaSeconds: 3 * 60 + 12,
    });
  });

  it("parses a subset (percent only)", () => {
    expect(parseTransferProgress("45%")).toEqual({ bytes: null, percent: 45, rateBytesPerSec: null, etaSeconds: null });
  });

  it("rejects phase banners and prose", () => {
    expect(parseTransferProgress("push: transferring 12 files (+3 metadata files) to spark2")).toBeNull();
    expect(parseTransferProgress("sync-local: publishing blobs")).toBeNull();
    expect(parseTransferProgress("")).toBeNull();
  });
});

describe("modelIdMatches", () => {
  it("matches case-insensitively in both directions", () => {
    expect(modelIdMatches("glm-5.3-flash-exl3", "GLM-5.3-Flash-EXL3")).toBe(true);
    expect(modelIdMatches("GLM-5.3-Flash-EXL3-snapshot", "GLM-5.3-Flash")).toBe(true);
    expect(modelIdMatches("qwen3-8b", "GLM-5.3")).toBe(false);
    expect(modelIdMatches(null, "GLM-5.3")).toBe(false);
  });
});

describe("setupChip", () => {
  it("derives the card chip from driver and health", () => {
    expect(setupChip({ status: "running", health: "healthy" })).toBe("healthy");
    expect(setupChip({ status: "running", health: "foreign" })).toBe("foreign");
    expect(setupChip({ status: "running", health: "timeout" })).toBe("failed");
    expect(setupChip({ status: "running", health: null })).toBe("starting");
    expect(setupChip({ status: "starting", health: null })).toBe("starting");
    expect(setupChip({ status: "stopping", health: null })).toBe("stopping");
    expect(setupChip({ status: "stopped", health: null })).toBe("stopped");
    expect(setupChip({ status: "failed", health: null })).toBe("failed");
  });
});

describe("contracts", () => {
  it("round-trips a setup info payload", () => {
    const info = setupInfoSchema.parse({
      id: "0b6c1c26-1f1e-4a2f-9c2a-9d6a2f7b1e01",
      name: "GLM-5.3-Flash-EXL3",
      kind: "cluster",
      model: "GLM-5.3-Flash-EXL3",
      port: 8081,
      headNodeId: "0b6c1c26-1f1e-4a2f-9c2a-9d6a2f7b1e02",
      nodes: [{ nodeId: "0b6c1c26-1f1e-4a2f-9c2a-9d6a2f7b1e03", role: "worker" }],
      scriptStart: "/home/me/glm/start.sh",
      scriptStop: "/home/me/glm/stop.sh",
      status: "starting",
      health: "starting",
      lastError: null,
      createdAt: "2026-10-18T10:00:00.000Z",
      updatedAt: "2026-10-18T10:00:00.000Z",
    });
    expect(info.startupTimeoutMs).toBe(15 * 60_000);
    expect(info.env).toEqual({ modelName: false, port: false, extraArgs: "", modelPath: false, custom: {} });
    // >8 nodes total is refused at the contract boundary.
    const tooMany = setupInfoSchema.safeParse({
      ...info,
      nodes: Array.from({ length: 8 }, (_, i) => ({
        nodeId: `0b6c1c26-1f1e-4a2f-9c2a-9d6a2f7b1e1${i}`,
        role: "worker",
      })),
    });
    expect(tooMany.success).toBe(false);
  });

  it("defaults env exports and validates them", () => {
    expect(envExportsSchema.parse({})).toEqual({ modelName: false, port: false, extraArgs: "", modelPath: false, custom: {} });
    expect(envExportsSchema.parse({ extraArgs: "--thinking" }).extraArgs).toBe("--thinking");
  });

  describe("custom environment variables (IR-370)", () => {
    const base = {
      name: "s",
      kind: "single" as const,
      model: "m",
      port: 8000,
      headNodeId: "0b6c1c26-1f1e-4a2f-9c2a-9d6a2f7b1e02",
      scriptStart: "/a/start.sh",
      scriptStop: "/a/stop.sh",
    };
    const create = (custom: unknown) => setupCreateSchema.safeParse({ ...base, env: { custom } });

    it("accepts literal values unchanged, including empty ones", () => {
      const custom = { A: "two words", _b1: "\"q\" 'q'", C: "x=y=z", D: "$HOME;`id`", E: "", F: "é 🚀", constructor: "x", path: "x" };
      const parsed = create(custom);
      expect(parsed.success && parsed.data.env.custom).toEqual(custom);
    });

    it.each([
      "PORT", "MODEL_NAME", "MODEL_PATH", "EXTRA_ARGS", "HOME", "USER", "LOGNAME", "PATH", "HF_HOME", "HF_HUB_CACHE", "XDG_STATE_HOME", "IRORI_X",
      "LD_PRELOAD", "GLIBC_TUNABLES", "GCONV_PATH", "SYSTEMD_LOG_LEVEL", "DBUS_SYSTEM_BUS_ADDRESS",
      "HF_TOKEN", "hf_token", "PASSWORD", "OPENAI_API_KEY", "my_secret", "DB_PASSWORD", "WANDB_TOKEN",
      "__proto__", "1A", "A-B", "A B", "A=B", "A\n", "é", "", "A".repeat(129),
    ])("refuses the name %j with a message naming it", (name) => {
      const message = customEnvNameError(name);
      expect(message).not.toBeNull();
      // JSON.parse, as the API receives it: `__proto__` arrives as an own key.
      const parsed = create(JSON.parse(`{${JSON.stringify(name)}: "v"}`));
      expect(parsed.success).toBe(false);
      expect(parsed.error!.issues[0]!.message).toBe(message);
      expect(parsed.error!.issues[0]!.path.slice(0, 2)).toEqual(["env", "custom"]);
      if (name !== "" && name.length < 129) expect(message).toContain(name.includes("\n") ? "A\\n" : name);
    });

    it("does not refuse names that only resemble a refused one", () => {
      for (const name of ["MAX_TOKENS", "PORTS", "TOKENIZER", "VLLM_PORT", "OLD_X", "A".repeat(128)]) expect(customEnvNameError(name)).toBeNull();
    });

    it("refuses bad values without echoing them", () => {
      for (const value of ["hush\n", "hush\u0000", "hush\t", "hush\u2028", "hush\ud800", `hush${"x".repeat(1021)}`, 7, null]) {
        const message = customEnvValueError("FLAG", value);
        expect(message).toMatch(/^FLAG: /);
        expect(message).not.toContain("hush");
        expect(create({ FLAG: value }).error!.issues[0]!.message).toBe(message);
      }
      expect(customEnvValueError("FLAG", "x".repeat(1024))).toBeNull();
    });

    it("caps the count and refuses anything but a map", () => {
      const vars = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`V${i}`, "1"]));
      expect(create(vars(MAX_CUSTOM_ENV_VARS)).success).toBe(true);
      expect(create(vars(MAX_CUSTOM_ENV_VARS + 1)).success).toBe(false);
      for (const bad of [[], "A=1", null, 3]) expect(create(bad).success).toBe(false);
    });

    it("defaults to none on create and stays absent on patch", () => {
      expect(setupCreateSchema.parse(base).env.custom).toEqual({});
      expect(setupCreateSchema.parse({ ...base, env: {} }).env.custom).toEqual({});
      expect(setupPatchSchema.parse({ env: { port: true } }).env!.custom).toBeUndefined();
      expect(setupPatchSchema.parse({ env: { custom: {} } }).env!.custom).toEqual({});
      expect(setupPatchSchema.safeParse({ env: { custom: { PATH: "/x" } } }).success).toBe(false);
    });
  });

  it("round-trips a staged transfer with progress", () => {
    const transfer = setupTransferSchema.parse({
      id: "0b6c1c26-1f1e-4a2f-9c2a-9d6a2f7b1e10",
      setupId: "0b6c1c26-1f1e-4a2f-9c2a-9d6a2f7b1e01",
      status: "running",
      stages: [
        { label: "NAS → spark2 (sync)", targetId: "0b6c1c26-1f1e-4a2f-9c2a-9d6a2f7b1e03", nodeId: "0b6c1c26-1f1e-4a2f-9c2a-9d6a2f7b1e02", kind: "sync-local", status: "running", progress: { bytes: 1000, percent: 64, rateBytesPerSec: 1024, etaSeconds: 12 } },
        { label: "HF → nas (download)", targetId: "0b6c1c26-1f1e-4a2f-9c2a-9d6a2f7b1e03", nodeId: "0b6c1c26-1f1e-4a2f-9c2a-9d6a2f7b1e04", kind: "download-queue", status: "pending" },
      ],
      createdAt: "2026-10-18T10:00:00.000Z",
      finishedAt: null,
    });
    expect(transfer.stages[0]!.progress!.percent).toBe(64);
    expect(transfer.stages[1]!.jobId).toBeNull();
    const bad = transferStageSchema.safeParse({ label: "x", nodeId: "not-a-uuid", kind: "sync-local", status: "pending" });
    expect(bad.success).toBe(false);
  });
});

describe("script arguments (IRI-184)", () => {
  const base = {
    name: "pico",
    kind: "single",
    model: "m",
    port: 8080,
    headNodeId: "0b6c1c26-1f1e-4a2f-9c2a-9d6a2f7b1e01",
    scriptStart: "/r/engine/server/service.sh",
    scriptStop: "/r/engine/server/service.sh",
  };

  it("defaults to no arguments on create and on the start frame", () => {
    const created = setupCreateSchema.parse(base);
    expect(created.scriptStartArgs).toEqual([]);
    expect(created.scriptStopArgs).toEqual([]);
    const frame = setupStartMsgSchema.parse({
      type: "setup-start",
      setupId: base.headNodeId,
      runId: base.headNodeId,
      scriptStart: base.scriptStart,
      scriptStop: base.scriptStop,
    });
    expect(frame.scriptStartArgs).toEqual([]);
    expect(frame.scriptStopArgs).toEqual([]);
  });

  it("keeps arguments verbatim and in order — shell syntax is just text", () => {
    const args = ["start", "two words", "$(id)", ";", "--x=1"];
    expect(setupCreateSchema.parse({ ...base, scriptStartArgs: args }).scriptStartArgs).toEqual(args);
    expect(setupPatchSchema.parse({ scriptStopArgs: ["stop"] })).toEqual({ scriptStopArgs: ["stop"] });
    // A patch that leaves them out does not reset them.
    expect(setupPatchSchema.parse({ name: "x" }).scriptStartArgs).toBeUndefined();
  });

  it("enforces the count, length and character limits", () => {
    const ok = (args: unknown): boolean => scriptArgsSchema.safeParse(args).success;
    expect(ok(Array.from({ length: MAX_SCRIPT_ARGS }, () => "a"))).toBe(true);
    expect(ok(Array.from({ length: MAX_SCRIPT_ARGS + 1 }, () => "a"))).toBe(false);
    expect(ok(["x".repeat(MAX_SCRIPT_ARG_LENGTH)])).toBe(true);
    expect(ok(["x".repeat(MAX_SCRIPT_ARG_LENGTH + 1)])).toBe(false);
    expect(ok([""])).toBe(false);
    expect(ok(["a\u0000b"])).toBe(false);
    expect(ok(["a\nb"])).toBe(false);
    expect(ok(["tab\there"])).toBe(false);
    expect(ok(["next\u0085line"])).toBe(false);
    expect(ok(["line\u2028sep"])).toBe(false);
    expect(ok(["para\u2029sep"])).toBe(false);
    expect(ok(["start", 7])).toBe(false);
    expect(ok("start")).toBe(false);
  });

  it("an agent hello may report the capability; older hellos omit it", () => {
    const hello = { type: "hello", schemaVersion: 1, agentVersion: "0.7.0", token: "t", hostname: "dgx-1" };
    expect(helloMsgSchema.parse(hello).scriptArgs).toBeUndefined();
    expect(helloMsgSchema.parse({ ...hello, scriptArgs: true }).scriptArgs).toBe(true);
  });
});

describe("engine bearer token (IRI-185)", () => {
  const base = {
    name: "pico",
    kind: "single",
    model: "m",
    port: 8080,
    headNodeId: "0b6c1c26-1f1e-4a2f-9c2a-9d6a2f7b1e01",
    scriptStart: "/r/start.sh",
    scriptStop: "/r/stop.sh",
  };

  it("is optional on create; a patch distinguishes replace, clear and keep", () => {
    expect(setupCreateSchema.parse(base).apiKey).toBeUndefined();
    expect(setupCreateSchema.parse({ ...base, apiKey: "sk-abc_123.~+/=" }).apiKey).toBe("sk-abc_123.~+/=");
    expect(setupCreateSchema.parse({ ...base, apiKey: null }).apiKey).toBeNull();
    expect(setupPatchSchema.parse({ apiKey: "sk-new" })).toEqual({ apiKey: "sk-new" });
    expect(setupPatchSchema.parse({ apiKey: null })).toEqual({ apiKey: null });
    expect("apiKey" in setupPatchSchema.parse({ name: "x" })).toBe(false);
  });

  it("accepts only what can be one HTTP header credential", () => {
    const ok = (token: unknown): boolean => engineApiKeySchema.safeParse(token).success;
    expect(ok("x".repeat(MAX_ENGINE_API_KEY_LENGTH))).toBe(true);
    expect(ok("x".repeat(MAX_ENGINE_API_KEY_LENGTH + 1))).toBe(false);
    expect(ok("")).toBe(false);
    expect(ok("two words")).toBe(false);
    expect(ok("line\nbreak")).toBe(false);
    expect(ok("inject\r\nX-Evil: 1")).toBe(false);
    expect(ok("tab\tbed")).toBe(false);
    expect(ok("nul\u0000l")).toBe(false);
    expect(ok("ünïcode")).toBe(false);
  });

  it("a setup read says whether a token is stored and has no field for the token itself", () => {
    const info = {
      ...base,
      id: base.headNodeId,
      status: "stopped",
      health: null,
      lastError: null,
      createdAt: "2026-11-29T00:00:00.000Z",
      updatedAt: "2026-11-29T00:00:00.000Z",
    };
    expect(setupInfoSchema.parse(info).apiKeySet).toBe(false);
    const parsed = setupInfoSchema.parse({ ...info, apiKeySet: true, apiKey: "sk-leak", apiKeyEnc: "v1:leak" });
    expect(parsed.apiKeySet).toBe(true);
    expect(JSON.stringify(parsed)).not.toContain("leak");
  });

  it("rides config-update per probed port; ports without one stay as they were", () => {
    const msg = configUpdateMsgSchema.parse({
      type: "config-update",
      cadenceMs: 2000,
      llmPorts: [{ port: 8080, apiKey: "sk-pico" }, { port: 8081 }],
    });
    expect(msg.llmPorts).toEqual([
      { port: 8080, host: "127.0.0.1", apiKey: "sk-pico" },
      { port: 8081, host: "127.0.0.1" },
    ]);
    expect(configUpdateMsgSchema.safeParse({ type: "config-update", cadenceMs: 2000, llmPorts: [{ port: 8080, apiKey: "a b" }] }).success).toBe(false);
  });
});

describe("pickPortEngineOwner / modelIdExact (IRI-187)", () => {
  type Row = { id: string; model?: string | null; started: number | null };
  const pick = (probe: string | null, rows: Row[]) =>
    pickPortEngineOwner(probe, rows, (r) => ({ model: r.model, lastStartedAtMs: r.started }))?.id ?? null;

  it("matches ids exactly regardless of case and org prefix", () => {
    expect(modelIdExact("deepseek-ai/DeepSeek-V4.1-Flash-1017", "DeepSeek-V4.1-Flash-1017")).toBe(true);
    expect(modelIdExact("glm-5.3-flash", "GLM-5.3-Flash-EXL3")).toBe(false);
    expect(modelIdExact(null, "x")).toBe(false);
  });

  it("gives the engine to the setup declaring its model, even one that never started", () => {
    const rows: Row[] = [
      { id: "glm", model: "GLM-5.3-Flash-EXL3", started: 1_000 },
      { id: "ds", model: "DeepSeek-V4.1-Flash-1017", started: null },
    ];
    expect(pick("deepseek-v4.1-flash-1017", rows)).toBe("ds");
    expect(pick("glm-5.3-flash-exl3", rows)).toBe("glm");
  });

  it("owns nothing when no setup declares the answering model", () => {
    expect(pick("qwen3-8b", [{ id: "glm", model: "GLM-5.3-Flash-EXL3", started: 1_000 }])).toBeNull();
  });

  it("prefers an exact match over a substring one, then the most recent start", () => {
    const rows: Row[] = [
      { id: "short", model: "GLM-5.3-Flash", started: 5_000 },
      { id: "exact", model: "GLM-5.3-Flash-EXL3", started: 1_000 },
    ];
    expect(pick("glm-5.3-flash-exl3", rows)).toBe("exact");
    const twins: Row[] = [
      { id: "older", model: "M", started: 1_000 },
      { id: "never", model: "M", started: null },
      { id: "newer", model: "M", started: 2_000 },
    ];
    expect(pick("m", twins)).toBe("newer");
  });

  it("never hands a live setup's engine to a parked sibling, and treats path prefixes as one model", () => {
    type LiveRow = Row & { live: boolean };
    const rows: LiveRow[] = [
      { id: "running-loose", model: "GLM-5.3-Flash", started: 1_000, live: true },
      { id: "parked-exact", model: "GLM-5.3-Flash-EXL3", started: null, live: false },
    ];
    const owner = pickPortEngineOwner("glm-5.3-flash-exl3", rows, (r) => ({ model: r.model, lastStartedAtMs: r.started, live: r.live }));
    expect(owner?.id).toBe("running-loose");
    // Same start (or none): the live row wins the tie.
    const tie: LiveRow[] = [
      { id: "parked", model: "M", started: null, live: false },
      { id: "adopted", model: "M", started: null, live: true },
    ];
    expect(pickPortEngineOwner("m", tie, (r) => ({ model: r.model, lastStartedAtMs: r.started, live: r.live }))?.id).toBe("adopted");
    expect(modelIdMatches("/models/qwen3-8b", "Qwen/Qwen3-8B")).toBe(true);
  });

  it("falls back to the most recent start when the model cannot be read or compared", () => {
    const rows: Row[] = [
      { id: "never", model: "A", started: null },
      { id: "ran", model: "B", started: 1_000 },
    ];
    expect(pick(null, rows)).toBe("ran");
    expect(pick(null, [{ id: "never", model: "A", started: null }])).toBeNull();
    // Callers that do not know the models keep the IR-155 rule.
    expect(pick("anything", [{ id: "ran", started: 1_000 }])).toBe("ran");
  });
});

describe("engine provenance wire format (IRI-189/191)", () => {
  it("an older agent's port snapshot parses as unknown provenance", async () => {
    const { llmPortSnapshotSchema } = await import("@irori/core");
    const old = llmPortSnapshotSchema.parse({ port: 8081, backend: "vllm", detected: true, probedAtMs: 1 });
    expect(old).toMatchObject({ listener: null, origin: "unknown", originSetupId: null });
  });

  it("carries listener identity and origin; setup-adopt requires the expected listener", async () => {
    const { llmPortSnapshotSchema, setupAdoptMsgSchema, setupStartMsgSchema } = await import("@irori/core");
    const snap = llmPortSnapshotSchema.parse({
      port: 8081,
      backend: "vllm",
      detected: true,
      probedAtMs: 1,
      listener: { pid: 10, startTime: 5, inode: 7 },
      origin: "external",
    });
    expect(snap.listener).toEqual({ pid: 10, startTime: 5, inode: 7, scope: null, container: null, predatesAgent: false });
    expect(() => llmPortSnapshotSchema.parse({ port: 1, backend: "vllm", detected: true, probedAtMs: 1, origin: "mine" })).toThrow();
    const id = "11111111-1111-4111-8111-111111111111";
    const base = { type: "setup-adopt", setupId: id, runId: id, scriptStart: "/s", scriptStop: "/t", servePort: 8081 };
    expect(() => setupAdoptMsgSchema.parse(base)).toThrow();
    expect(setupAdoptMsgSchema.parse({ ...base, expect: { pid: 10, startTime: 5 } }).scriptStopArgs).toEqual([]);
    // servePort is optional on setup-start (older hubs omit it).
    expect(setupStartMsgSchema.parse({ type: "setup-start", setupId: id, runId: id, scriptStart: "/s", scriptStop: "/t" }).servePort).toBeUndefined();
  });
});
