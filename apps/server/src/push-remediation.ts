import { JobBusyError, JobDispatchError, parsePushBlocked, type JobsService, type PushBlockedEvent } from "./jobs-service.js";

/**
 * ADR-0014 push remediation: when a push job fails because its preflight
 * reported a provisionable gap (ssh trust, destination rsync/modelctl), the
 * hub dispatches the provisioning jobs and re-creates the push once. Private
 * keys stay on the node that generated them — only public material moves
 * through job output.
 */

export interface RemediationNode {
  id: string;
  host: string;
  cacheUser: string | null;
}

export interface PushRemediationDeps {
  jobs: Pick<JobsService, "create" | "get">;
  getNode: (id: string) => Promise<RemediationNode | null>;
  getNodes: () => Promise<RemediationNode[]>;
  /** IRI-167: resolve a push host (registry host or fabric address) to a node id. */
  resolveNodeId?: (host: string) => Promise<string | null>;
  /** IRI-178: called once per repaired push with how the repair ended. */
  onOutcome?: (jobId: string, outcome: Exclude<PushRemediationState, { state: "wiring" }>) => void;
  log?: (message: string) => void;
}

const TERMINAL = new Set(["succeeded", "failed", "canceled"]);
const BUSY_RETRIES = 6;
const BUSY_BACKOFF_MS = 5_000;
const TERMINAL_TIMEOUT_MS = 300_000;
const TERMINAL_POLL_MS = 2_000;
const PUBKEY_MARKER = "IRORI_TRANSFER_PUBKEY=";
const HOSTKEY_MARKER = "IRORI_HOSTKEY=";

/** IRI-178: where the repair of one failed push stands. In memory only —
 *  after a hub restart the job reads as plainly failed, as before. */
export type PushRemediationState =
  | { state: "wiring" }
  | { state: "retried"; retryJobId: string }
  | { state: "gave-up"; reason: string };

export interface PushRemediation {
  (event: PushBlockedEvent): void;
  /** The repair state of a failed push job, null when the hub never repaired it. */
  stateOf(jobId: string): PushRemediationState | null;
}

/** Remembered repair states; the oldest are dropped past this. */
const MAX_STATES = 500;

export function createPushRemediation(deps: PushRemediationDeps): PushRemediation {
  const states = new Map<string, PushRemediationState>();
  const record = (jobId: string, next: PushRemediationState): void => {
    states.delete(jobId); // re-insert: Map order is the eviction order
    states.set(jobId, next);
    for (const oldest of states.keys()) {
      if (states.size <= MAX_STATES) break;
      states.delete(oldest);
    }
  };
  const settle = (jobId: string, outcome: Exclude<PushRemediationState, { state: "wiring" }>): void => {
    record(jobId, outcome);
    if (outcome.state === "gave-up") deps.log?.(`[irori-server] push remediation: gave up on ${jobId} — ${outcome.reason}`);
    try {
      deps.onOutcome?.(jobId, outcome);
    } catch (err) {
      deps.log?.(`[irori-server] push remediation: outcome hook failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const onBlocked = (event: PushBlockedEvent): void => {
    // The `_remediated` guard makes the re-push single-shot: if the gap
    // persists, the second preflight failure stands for the owner to read.
    if ((event.params as { _remediated?: unknown })._remediated === true) return;
    const parsed = parsePushBlocked(event.output);
    if (parsed === null) return;
    // Synchronously, before anything else learns the job failed: the job
    // view and the setup-transfer runner read this to tell "being repaired"
    // from "failed".
    record(event.jobId, { state: "wiring" });
    void remediate(event, parsed).then(
      (outcome) => settle(event.jobId, outcome),
      (err) => settle(event.jobId, { state: "gave-up", reason: err instanceof Error ? err.message : String(err) }),
    );
  };
  return Object.assign(onBlocked, { stateOf: (jobId: string) => states.get(jobId) ?? null });

  async function remediate(
    event: PushBlockedEvent,
    parsed: NonNullable<ReturnType<typeof parsePushBlocked>>,
  ): Promise<Exclude<PushRemediationState, { state: "wiring" }>> {
    const gaveUp = (reason: string): { state: "gave-up"; reason: string } => ({ state: "gave-up", reason });
    const params = event.params as {
      name?: unknown;
      hosts?: unknown;
      jobs?: unknown;
      cacheDir?: unknown;
      ssh?: unknown;
      _remediated?: unknown;
    };
    const hosts = Array.isArray(params.hosts)
      ? params.hosts.filter((h): h is string => typeof h === "string" && h.length > 0)
      : [];
    if (hosts.length === 0 || typeof params.name !== "string") return gaveUp("the push has no destination host or model name");

    // The destination is addressed `user@host` (ADR-0011); resolve it to a
    // node so the provisioning jobs ride the agents' authenticated channels.
    const destTarget = hosts[0]!;
    const at = destTarget.indexOf("@");
    const destUser = at >= 0 ? destTarget.slice(0, at) : null;
    const destHost = at >= 0 ? destTarget.slice(at + 1) : destTarget;
    const nodes = await deps.getNodes();
    const destId = deps.resolveNodeId === undefined ? null : await deps.resolveNodeId(destHost).catch(() => null);
    const dest = nodes.find((n) => n.host === destHost) ?? (destId === null ? null : (nodes.find((n) => n.id === destId) ?? null));
    if (dest === null) return gaveUp(`no node is registered for ${destHost}`);
    const source = await deps.getNode(event.nodeId);
    if (source === null) return gaveUp("the source node is no longer registered");
    const sourceUser = source.cacheUser ?? "root";
    const destCacheUser = destUser ?? dest.cacheUser ?? sourceUser;
    // Each step says why it stopped: failed, never started (busy), or timed out.
    const why = { text: "" };
    const stepFailed = (step: string): { state: "gave-up"; reason: string } => gaveUp(`${step}: ${why.text}`);

    if (parsed.needsRsync) {
      if ((await runJob(dest.id, "ensure-rsync", {}, deps.log, why)) === null) return stepFailed("ensure-rsync on the destination");
    }
    if (parsed.needsModelctl) {
      if ((await runJob(dest.id, "modelctl-install", destUser === null ? {} : { user: destCacheUser }, deps.log, why)) === null) {
        return stepFailed("modelctl-install on the destination");
      }
    }
    if (parsed.needsKeys) {
      const ensure = await runJob(event.nodeId, "transfer-key-ensure", { user: sourceUser }, deps.log, why);
      if (ensure === null) return stepFailed("transfer-key-ensure on the source");
      const publicKey = ensure.output
        .map((o) => o.line)
        .find((l) => l.startsWith(PUBKEY_MARKER))
        ?.slice(PUBKEY_MARKER.length)
        .trim();
      if (publicKey === undefined || publicKey.length === 0) return gaveUp("transfer-key-ensure produced no public key");
      const authorize = await runJob(dest.id, "transfer-key-authorize", { user: destCacheUser, publicKey }, deps.log, why);
      if (authorize === null) return stepFailed("transfer-key-authorize on the destination");
      const rawKeys = authorize.output.map((o) => o.line).filter((l) => l.startsWith(HOSTKEY_MARKER)).map((l) => l.slice(HOSTKEY_MARKER.length));
      if (rawKeys.length === 0) return gaveUp("transfer-key-authorize produced no host keys");
      // IRI-167: a fabric push dials one address per lane; every address of
      // this destination needs its own known_hosts entry.
      const destHosts = [destHost];
      for (const h of hosts.slice(1)) {
        const name = h.includes("@") ? h.slice(h.indexOf("@") + 1) : h;
        if (destHosts.includes(name)) continue;
        const owner = deps.resolveNodeId === undefined ? null : await deps.resolveNodeId(name).catch(() => null);
        if (owner === dest.id || nodes.find((n) => n.host === name)?.id === dest.id) destHosts.push(name);
      }
      for (const host of destHosts) {
        const hostKeys = rawKeys.map((k) => normalizeHostKey(host, k));
        if ((await runJob(event.nodeId, "transfer-hostkey-pin", { user: sourceUser, host, hostKeys }, deps.log, why)) === null) {
          return stepFailed(`transfer-hostkey-pin for ${host}`);
        }
      }
    }
    // IRI-178: the re-push names the job it replaces, so the two read as one.
    const retry = await createRetry(event.nodeId, { ...params, _remediated: true, _retryOf: event.jobId });
    if (retry === null) return gaveUp("the source node stayed busy, so the push was not re-run — push again");
    deps.log?.(`[irori-server] push remediation: wire complete — push re-dispatched to ${destHost}`);
    return { state: "retried", retryJobId: retry };
  }

  /** The re-push waits out a busy source like every other step; a refusal
   *  (JobDispatchError — the fabric rule, an offline node) is final. */
  async function createRetry(nodeId: string, params: Record<string, unknown>): Promise<string | null> {
    for (let attempt = 0; attempt < BUSY_RETRIES; attempt += 1) {
      try {
        return (await deps.jobs.create(nodeId, "push", params)).id;
      } catch (err) {
        if (!(err instanceof JobBusyError)) throw err;
        await sleep(BUSY_BACKOFF_MS);
      }
    }
    return null;
  }

  async function runJob(
    nodeId: string,
    kind: string,
    params: Record<string, unknown>,
    log?: (message: string) => void,
    why: { text: string } = { text: "" },
  ): Promise<{ output: Array<{ line: string }> } | null> {
    let jobId: string | null = null;
    for (let attempt = 0; attempt < BUSY_RETRIES; attempt += 1) {
      try {
        const row = await deps.jobs.create(nodeId, kind, params);
        jobId = row.id;
        break;
      } catch (err) {
        // One active job per node: wait out inventory reads and other stages.
        if (err instanceof JobBusyError || err instanceof JobDispatchError) {
          await sleep(BUSY_BACKOFF_MS);
          continue;
        }
        throw err;
      }
    }
    if (jobId === null) {
      log?.(`[irori-server] push remediation: ${kind} on ${nodeId} stayed busy`);
      why.text = "could not start: the node stayed busy or offline";
      return null;
    }
    const deadline = Date.now() + TERMINAL_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const row = await deps.jobs.get(jobId);
      if (row === null) {
        why.text = "its job record disappeared";
        return null;
      }
      if (TERMINAL.has(row.status)) {
        if (row.status !== "succeeded") log?.(`[irori-server] push remediation: ${kind} on ${nodeId} ${row.status}`);
        why.text = `${row.status} (see that job's output)`;
        return row.status === "succeeded" ? row : null;
      }
      await sleep(TERMINAL_POLL_MS);
    }
    log?.(`[irori-server] push remediation: ${kind} on ${nodeId} timed out`);
    why.text = `did not finish within ${TERMINAL_TIMEOUT_MS / 60_000} minutes`;
    return null;
  }

  function sleep(ms: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, ms);
    return promise;
  }
}

/** Normalizes an `/etc/ssh/ssh_host_*.pub` line to a `host type base64` known_hosts entry. */
function normalizeHostKey(host: string, line: string): string {
  const t = line.trim().split(/\s+/);
  return `${host} ${t[0] ?? "ssh-ed25519"} ${t[1] ?? ""}`.trimEnd();
}
