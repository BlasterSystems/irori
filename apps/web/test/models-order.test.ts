import { afterEach, describe, expect, it, vi } from "vitest";
import modelsViewSource from "../src/components/ModelsView.vue?raw";
import { fetchAllModelsNamed, jobBeingRepaired, jobSheetChip, jobSheetNext, remediationNote, loadPushStreams, modelNameCompare, PUSH_STREAMS_KEY, pushStreamsInput, savePushStreams } from "../src/models";

const entry = (name: string) => ({
  name,
  runtime: "vllm",
  repository: `org/${name}`,
  bytes: 1,
  firstSeenAt: "2026-10-30T00:00:00.000Z",
  updatedAt: "2026-10-30T00:00:00.000Z",
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("modelNameCompare (IRI-051)", () => {
  it("orders numerically inside names: 2.75bpw before 4bpw before 10bpw", () => {
    const sorted = ["X-10b", "X-4bpw", "X-2.75bpw"].map(entry).sort(modelNameCompare).map((e) => e.name);
    expect(sorted).toEqual(["X-2.75bpw", "X-4bpw", "X-10b"]);
  });

  it("is case-insensitive so lowercase entries stay family-adjacent", () => {
    const sorted = ["GLM-5.3-Flash-EXL3-4bpw", "glm-5.3-flash-dflash2", "GLM-5.3-EXL3-2.75bpw-TensorFold"].map(entry).sort(modelNameCompare).map((e) => e.name);
    expect(sorted).toEqual(["GLM-5.3-EXL3-2.75bpw-TensorFold", "glm-5.3-flash-dflash2", "GLM-5.3-Flash-EXL3-4bpw"]);
  });
});

describe("fetchAllModelsNamed (IRI-051)", () => {
  it("fetches every page until the server total is reached and returns a name-sorted merge", async () => {
    // 60 models in scrambled order across 3 pages of 25; page windows are
    // collation-selected server-side, so the merge must re-sort client-side.
    const catalog = Array.from({ length: 60 }, (_, i) => entry(`m-${String(59 - i).padStart(2, "0")}`));
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const page = Number(/page=(\d+)/.exec(String(input))?.[1] ?? 1);
      const models = catalog.slice((page - 1) * 25, page * 25);
      return new Response(JSON.stringify({ page, pageSize: 25, total: catalog.length, models }), { status: 200, headers: { "content-type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const all = await fetchAllModelsNamed("");
    expect(all).toHaveLength(60);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (let i = 1; i < all.length; i++) expect(modelNameCompare(all[i - 1]!, all[i]!)).toBeLessThanOrEqual(0);
    expect(all[0]!.name).toBe("m-00");
    expect(all[59]!.name).toBe("m-59");
  });

  it("stops on an empty page even when the total over-reports", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const page = Number(/page=(\d+)/.exec(String(input))?.[1] ?? 1);
      return new Response(JSON.stringify({ page, pageSize: 25, total: 999, models: page === 1 ? [entry("only-one")] : [] }), { status: 200, headers: { "content-type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    const all = await fetchAllModelsNamed("");
    expect(all.map((m) => m.name)).toEqual(["only-one"]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("push stream prompt (IRI-179)", () => {
  const storage = (initial: string | null) => {
    let value = initial;
    return { getItem: (k: string) => (k === PUSH_STREAMS_KEY ? value : null), setItem: (_k: string, v: string) => void (value = v), get value() { return value; } };
  };

  it("opens with 8, or the last valid choice", () => {
    expect(loadPushStreams(storage(null))).toBe(8);
    expect(loadPushStreams(storage("16"))).toBe(16);
    expect(loadPushStreams(storage("1"))).toBe(1);
    for (const junk of ["0", "17", "4.5", "x", "", "1e1", "-2", "008 "]) expect(loadPushStreams(storage(junk))).toBe(8);
    expect(loadPushStreams(null)).toBe(8);
    expect(loadPushStreams({ getItem: () => { throw new Error("blocked"); } })).toBe(8);
  });

  it("remembers the choice and survives blocked storage", () => {
    const s = storage(null);
    savePushStreams(s, 12);
    expect(s.value).toBe("12");
    expect(loadPushStreams(s)).toBe(12);
    expect(() => savePushStreams({ setItem: () => { throw new Error("blocked"); } }, 4)).not.toThrow();
    expect(() => savePushStreams(null, 4)).not.toThrow();
  });

  it("accepts only whole numbers from 1 to 16 from the field", () => {
    expect([1, 8, 16, "1", " 12 ", "16"].map(pushStreamsInput)).toEqual([1, 8, 16, 1, 12, 16]);
    expect([0, 17, 2.5, "", "0", "17", "2.5", "1e1", "-1", "abc", null, undefined].map(pushStreamsInput)).toEqual(Array(12).fill(null));
  });
});

describe("ModelsView push prompt markup (IRI-179)", () => {
  it("asks before pushing and sends the chosen stream count", () => {
    expect(modelsViewSource).toContain('@click="askPush(row)"');
    expect(modelsViewSource).not.toMatch(/'push',[^\n]*jobs: 4/);
    expect(modelsViewSource).toContain('await runJob(ask.viaId, "push", { name: selected.value, hosts: ask.hosts, jobs: streams });');
    expect(modelsViewSource).toContain('<label class="stat__sub" for="push-streams">Parallel jobs</label>');
    expect(modelsViewSource).toContain("Percent progress is shown only with one job.");
    // The job sheet's context line names the stream count.
    expect(modelsViewSource).toContain('parts.push(`${streams} ${streams === 1 ? "stream" : "streams"}`);');
    // Cancel only closes the ask; the submit is disabled on an invalid count.
    expect(modelsViewSource).toContain('type="button" @click="pushAsk = null">Cancel</button>');
    expect(modelsViewSource).toContain('type="submit" :disabled="pushStreamsChosen === null">Push</button>');
  });
});

describe("a repaired push reads as one push (IRI-178)", () => {
  const retry = "11111111-1111-4111-8111-111111111111";
  const failed = (remediation?: unknown) => ({ status: "failed" as const, remediation: remediation as never });

  it("shows wiring instead of failed while the hub repairs", () => {
    expect(jobSheetChip(failed({ state: "wiring" }))).toEqual({ label: "wiring", cls: "chip--accent" });
    expect(jobBeingRepaired(failed({ state: "wiring" }))).toBe(true);
    expect(jobSheetChip(failed()).label).toBe("failed");
    expect(jobSheetChip(failed({ state: "retried", retryJobId: retry })).label).toBe("failed");
    expect(jobSheetChip(failed({ state: "gave-up", reason: "x" })).label).toBe("failed");
    // Only a failed job can be "wiring".
    expect(jobSheetChip({ status: "succeeded", remediation: { state: "wiring" } }).label).toBe("succeeded");
  });

  it("keeps polling during the repair and moves to the re-run of a push it watched", () => {
    expect(jobSheetNext({ status: "running" }, false)).toBe("poll");
    expect(jobSheetNext({ status: "queued" }, false)).toBe("poll");
    expect(jobSheetNext(failed({ state: "wiring" }), false)).toBe("poll");
    expect(jobSheetNext(failed({ state: "retried", retryJobId: retry }), true)).toEqual({ follow: retry });
    // Opened from history: stay on the failed job, the note links onward.
    expect(jobSheetNext(failed({ state: "retried", retryJobId: retry }), false)).toBe("stop");
    expect(jobSheetNext(failed({ state: "retried" }), true)).toBe("stop");
    expect(jobSheetNext(failed({ state: "gave-up", reason: "busy" }), true)).toBe("stop");
    expect(jobSheetNext(failed(), true)).toBe("stop");
    expect(jobSheetNext({ status: "succeeded" }, true)).toBe("stop");
    expect(jobSheetNext({ status: "canceled" }, true)).toBe("stop");
  });

  it("explains what the hub did and links the re-run", () => {
    expect(remediationNote(failed())).toBeNull();
    expect(remediationNote({ status: "running" })).toBeNull();
    expect(remediationNote(failed({ state: "wiring" }))).toMatchObject({ retryJobId: null, text: expect.stringContaining("will re-run this push") });
    expect(remediationNote(failed({ state: "retried", retryJobId: retry }))).toEqual({ text: "The hub fixed the gap and re-ran this push.", retryJobId: retry });
    expect(remediationNote(failed({ state: "gave-up", reason: "transfer-key-ensure on the source did not succeed" }))).toEqual({
      text: "The hub could not repair this push: transfer-key-ensure on the source did not succeed.",
      retryJobId: null,
    });
  });

  it("renders the note and the wiring chip in the sheet", () => {
    expect(modelsViewSource).toContain('<span class="chip" :class="jobSheetChip(job.job).cls">{{ jobSheetChip(job.job).label }}</span>');
    expect(modelsViewSource).toContain('@click="openJob(jobRepairNote.retryJobId)">Open the re-run</button>');
    expect(modelsViewSource).toContain("void openJob(next.follow);");
  });
});
