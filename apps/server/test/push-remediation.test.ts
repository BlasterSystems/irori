import { describe, expect, it, vi } from "vitest";
import { JobDispatchError, parsePushBlocked } from "../src/jobs-service.js";
import { createPushRemediation, type PushRemediationState } from "../src/push-remediation.js";

const line = (l: string) => ({ seq: 0, line: l });

describe("parsePushBlocked", () => {
  it("detects each remediable gap (ADR-0014)", () => {
    expect(parsePushBlocked([line("IRORI_PREFLIGHT (dgx3): ssh auth failed — the transfer key is not authorized")])).toEqual({
      needsKeys: true,
      needsRsync: false,
      needsModelctl: false,
    });
    expect(parsePushBlocked([line("IRORI_PREFLIGHT (dgx3): destination rsync missing — the hub installs it")])).toEqual({
      needsKeys: false,
      needsRsync: true,
      needsModelctl: false,
    });
    expect(parsePushBlocked([line("IRORI_PREFLIGHT (dgx3): destination modelctl missing — provisioned automatically")])).toEqual({
      needsKeys: false,
      needsRsync: false,
      needsModelctl: true,
    });
  });

  it("combines gaps across hosts", () => {
    expect(
      parsePushBlocked([
        line("IRORI_PREFLIGHT (a): ssh auth failed — x"),
        line("IRORI_PREFLIGHT (b): destination rsync missing — y"),
      ]),
    ).toEqual({ needsKeys: true, needsRsync: true, needsModelctl: false });
  });

  it("returns null for unreachable hosts — nothing to provision", () => {
    expect(parsePushBlocked([line("IRORI_PREFLIGHT (dgx3): unreachable — Connection timed out")])).toBeNull();
  });

  it("returns null for non-preflight failures and empty output", () => {
    expect(parsePushBlocked([line("rsync: connection unexpectedly closed")])).toBeNull();
    expect(parsePushBlocked([])).toBeNull();
  });
});

/** IRI-178: the repair of a failed push is one visible operation. */
describe("push remediation state", () => {
  const nodes = [
    { id: "src", host: "dgx4.lan", cacheUser: "op" },
    { id: "dst", host: "dgx1.lan", cacheUser: "op" },
  ];
  const blocked = (jobId: string, params: Record<string, unknown> = {}) => ({
    jobId,
    nodeId: "src",
    params: { name: "m", hosts: ["op@dgx1.lan"], jobs: 8, ...params },
    output: [{ seq: 0, line: "IRORI_PREFLIGHT (op@dgx1.lan): destination host key not pinned — the hub is wiring the pair and will re-run this push" }],
  });

  function harness(opts: { failKind?: string; refusePush?: boolean } = {}) {
    const created: Array<{ nodeId: string; kind: string; params: Record<string, unknown> }> = [];
    const outcomes: Array<[string, PushRemediationState]> = [];
    const jobs = {
      create: vi.fn(async (nodeId: string, kind: string, params: Record<string, unknown>) => {
        if (kind === "push" && opts.refusePush) throw new JobDispatchError("push refused: dgx4 has no up fabric link to dgx1");
        created.push({ nodeId, kind, params });
        return { id: `${kind}-${created.length}` } as never;
      }),
      get: vi.fn(async (jobId: string) => {
        const kind = jobId.replace(/-\d+$/, "");
        const output =
          kind === "transfer-key-ensure"
            ? [{ seq: 0, line: "IRORI_TRANSFER_PUBKEY=ssh-ed25519 AAAA irori-transfer" }]
            : kind === "transfer-key-authorize"
              ? [{ seq: 0, line: "IRORI_HOSTKEY=ssh-ed25519 BBBB root@dgx1" }]
              : [];
        return { id: jobId, status: kind === opts.failKind ? "failed" : "succeeded", output } as never;
      }),
    };
    const remediate = createPushRemediation({
      jobs,
      getNode: async (id) => nodes.find((n) => n.id === id) ?? null,
      getNodes: async () => nodes,
      onOutcome: (jobId, outcome) => outcomes.push([jobId, outcome]),
    });
    return { remediate, created, outcomes };
  }
  const settled = () => new Promise((r) => setTimeout(r, 30));

  it("is wiring at once, then names the re-push that replaces the failed job", async () => {
    const { remediate, created, outcomes } = harness();
    expect(remediate.stateOf("j1")).toBeNull();
    remediate(blocked("j1"));
    // Synchronously: whoever learns of the failure next sees the repair.
    expect(remediate.stateOf("j1")).toEqual({ state: "wiring" });
    await settled();
    const push = created.at(-1)!;
    expect(push).toMatchObject({ nodeId: "src", kind: "push", params: { name: "m", hosts: ["op@dgx1.lan"], jobs: 8, _remediated: true, _retryOf: "j1" } });
    const retried = { state: "retried", retryJobId: `push-${created.length}` };
    expect(remediate.stateOf("j1")).toEqual(retried);
    expect(outcomes).toEqual([["j1", retried]]);
  });

  it("gives up with the step that failed and re-runs nothing", async () => {
    const { remediate, created, outcomes } = harness({ failKind: "transfer-key-authorize" });
    remediate(blocked("j2"));
    await settled();
    expect(created.some((c) => c.kind === "push")).toBe(false);
    expect(remediate.stateOf("j2")).toEqual({ state: "gave-up", reason: "transfer-key-authorize on the destination did not succeed (see that job's output)" });
    expect(outcomes).toHaveLength(1);
  });

  it("gives up with the hub's reason when the re-push is refused", async () => {
    const { remediate, outcomes } = harness({ refusePush: true });
    remediate(blocked("j3"));
    await settled();
    expect(remediate.stateOf("j3")).toEqual({ state: "gave-up", reason: "push refused: dgx4 has no up fabric link to dgx1" });
    expect(outcomes.map(([id, o]) => [id, o.state])).toEqual([["j3", "gave-up"]]);
  });

  it("gives up when the destination is not a registered node", async () => {
    const { remediate } = harness();
    remediate(blocked("j4", { hosts: ["op@elsewhere.lan"] }));
    await settled();
    expect(remediate.stateOf("j4")).toEqual({ state: "gave-up", reason: "no node is registered for elsewhere.lan" });
  });

  it("leaves a second failure and a non-remediable failure as plain failures", async () => {
    const { remediate, created, outcomes } = harness();
    remediate(blocked("j5", { _remediated: true }));
    remediate({ ...blocked("j6"), output: [{ seq: 0, line: "IRORI_PREFLIGHT (op@dgx1.lan): unreachable — Connection timed out" }] });
    remediate({ ...blocked("j7"), output: [{ seq: 0, line: "rsync: connection unexpectedly closed" }] });
    await settled();
    expect([remediate.stateOf("j5"), remediate.stateOf("j6"), remediate.stateOf("j7")]).toEqual([null, null, null]);
    expect(created).toEqual([]);
    expect(outcomes).toEqual([]);
  });

  it("forgets the oldest states past its bound", async () => {
    const { remediate } = harness({ failKind: "transfer-key-ensure" });
    for (let i = 0; i < 520; i += 1) remediate(blocked(`old-${i}`));
    await settled();
    expect(remediate.stateOf("old-0")).toBeNull();
    expect(remediate.stateOf("old-519")?.state).toBe("gave-up");
  });
});
