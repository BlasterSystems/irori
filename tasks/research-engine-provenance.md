# Research: engine provenance (did Irori start it?) and reading the model without the API

**Tracker target:** Jira `IR`: epic IR-307; IRI-189 = IR-308, IRI-190 = IR-309, IRI-191 = IR-310 (created 2026-11-29 on approval). Mirrored as `IRI-<n>` task files.

## Summary

Two questions from the operator after IR-303:

1. **"Can we find the model from `/v1/models`?"** Yes, and the probe already does. When it fails, it is for one of three reasons:
   - the engine requires a token (it answers 401);
   - the old agent reports a stale model (fixed in IR-305, but no node has the new agent yet);
   - `data[0]` is a path or alias rather than the model name.

   There is a second source that needs no token. The agent runs as root, so it can find the process listening on the port and read the model from that process's command line, locally, without contacting the engine.
2. **"Check whether the model was started by Irori or not."** Today Irori cannot tell. Ownership is inferred from model ids and start order (IR-155 → IRI-187). The agent can establish it as fact: map port → listening socket → process → cgroup. Irori starts every engine in a per-setup `irori-setup-*` scope unit (ADR-0017), so membership in that scope proves Irori launched it.

   Engines started inside Docker are the exception. They run in Docker's cgroup, so for them Irori records the listener's identity at the moment its own start comes up, and compares against that later.

With provenance in place, the hub stops guessing. "Running" means this setup's engine. An engine on the port that Irori did not start reads as **external**, and the operator decides whether the setup should take it over.

## Current state (evidence)

- **`/v1/models` is read today.** `apps/agent/src/llm-probe.ts:476-485` (step 4 of `detect()`):
  - only `data[0].id` is used, normalized by `normalizeModelId` (`:245`, which handles HF-cache paths);
  - a 401 is counted as detected, with the model left unread (`:477`).
  - Other model sources: llama.cpp `/props` alias (`:605`), Ollama `/api/tags`, LM Studio, and the model path from metrics (`:760`).
- **Stale model.** Fixed on `main` (`detect()` now clears `this.model`), but every node still runs the previous bundle: `GET /api/v1/nodes` reports `bundle.state: "behind"` on DGX-1 to DGX-4 and the NAS (checked 2026-11-29 12:35 UTC). So DGX-1:8081 reporting `GLM-5.3-Flash-EXL3` can still be the old agent's stale value. [INFERENCE: not confirmed on the node.]
- **What the agent knows about engines it started:**
  - a driver record per setup with `pid`/`pgid` and, under ADR-0017, `scopeUnit` (`apps/agent/src/setups.ts:157-174`);
  - scope unit names are `irori-setup-<8 hex>-<4 hex>` (`:245-249`);
  - liveness is `kill(-pgid, 0)` or `systemctl is-active <unit>` (`:187`, `:251`).
  - None of this is linked to the probed port. The probe (`llm-probe.ts`) never asks which process answers.
- **Daemonized recipes** (`docker run -d`, script exits 0) leave the engine outside the recorded group (`setups.ts:707-713`; `docs/API.md:834`). The engine then runs under Docker's cgroup, not the setup's scope.
- **The hub infers ownership** from the probe's model id only: `pickPortEngineOwner` (`packages/core/src/setups.ts`), used by `evaluateHealth`, the driver-truth poll, and Start in `apps/server/src/setups-service.ts`.
- **The agent is root** (ADR-0003), so it can read `/proc/net/tcp{,6}`, `/proc/<pid>/fd`, `/proc/<pid>/cgroup` and `/proc/<pid>/cmdline` for any process. It already reads procfs for link facts (`apps/agent/src/link-facts.ts`).

## Gap analysis

| Want | Have |
|---|---|
| Know whether the engine on a port was started by Irori, and by which setup | Inferred from model id + start order |
| Read the model of a token-protected engine without sending it a token | Token loan (IRI-188) |
| Detect "same model, but restarted by hand" | Indistinguishable from Irori's own engine |
| Show "external" engines honestly in the UI | Shown as a setup's engine, or as unmanaged |

## Proposed design

### A. Listener identity on the probe snapshot (agent → hub)

For each probed port, the agent resolves the listener:
1. Find the LISTEN socket for the port in `/proc/net/tcp` and `/proc/net/tcp6` (state `0A`) and take its socket inode. These files are cheap to read on every pass.
2. Only when the inode changes, scan `/proc/*/fd` for `socket:[inode]` to get the owning pid. Read that pid's start time (`/proc/<pid>/stat` field 22), its cgroup path, and its comm.
3. Send `listener: { inode, pid, startTime, scope: "irori-setup-…" | null, container: "<docker id>" | null } | null` on the port snapshot.

The listener object carries no command line and no environment: they can hold secrets such as `--api-key`.

### B. Provenance verdict (agent, with the hub's help)

The agent turns the listener into `origin`, also sent on the snapshot:
- **`irori`**, with the setup id: the listener's cgroup is a scope unit that one of the agent's driver records owns. This is proof.
- **`irori`** (recorded): no scope match, but the listener equals the identity the agent recorded when that setup's start came up. On a setup's first healthy pass after an Irori start, the agent stores `{inode, pid, startTime, container}` in the driver record. This covers Docker and daemonized recipes.
- **`external`**: anything else, including an engine of the same model restarted by hand.
- **`unknown`**: the listener cannot be resolved (non-root agent, or a socket in another network namespace).

**ADR needed.** This defines provenance as agent-asserted fact, and changes how the hub treats an external engine.

### C. Model from the command line (agent-local, token-free)

When `/v1/models` gives no model (401 or empty), the agent reads `/proc/<pid>/cmdline` of the listener **locally**. It extracts only the model flags: `--served-model-name`, `--model`/`-m`, or the positional model path for `vllm serve <model>`, `llama-server -m`, `sglang --model-path`, and ds4/q27 equivalents. The result passes through `normalizeModelId`, and nothing else from the command line leaves the node.

For a token-protected hand-started engine, this makes the token loan (IRI-188) unnecessary. The probe then needs a token only for metrics. Proposed: keep the loan for metrics, but make the command line the first source for the model.

**Docker caveat.** Container processes are visible from the host pid namespace, so their command line is readable. With `-p` publishing, the listener is `docker-proxy`. Then the agent reads the container id from the proxy's arguments and gets the model from `docker inspect` (Args) [INFERENCE: whether the Docker socket is on the node is not verified].

### D. The hub uses provenance before model ids

- If `origin` is `irori` with a setup id, that setup owns the engine. This is definitive, and the model only sets health (healthy or foreign).
- If `origin` is `external`, no setup owns it automatically. A setup that declares the model reads **"stopped · external engine serving <model> on :8081"**. The Serve card offers **Adopt** (the setup takes it over) and **Stop external** (disabled; Irori has no script for it). Pressing Start while an external engine holds the port is refused with that wording.
- If `origin` is `unknown` (an older agent), the IRI-187 model rule applies, as today.
- The running-engines list gets a **"started outside Irori"** tag.

### Rejected alternatives

- **Model id only (today).** It cannot tell a hand restart of the same model from Irori's own engine.
- **Ship the full command line to the hub.** It leaks `--api-key` and other secrets.
- **Provenance by pgid alone.** It misses daemonized and Docker engines, which are exactly the IR-151 cases.
- **Keep auto-adoption for external engines** (current behaviour). The operator asked to know whether Irori started it. Silently adopting erases that, and Stop then runs a script that may not even stop the external engine.

## Phased delivery plan

**Epic:** Engine provenance: did Irori start it?

| # | Story | Priority | Depends |
|---|---|---|---|
| IRI-189 | Agent: listener identity per probed port + `origin` verdict (scope proof; recorded identity for daemonized/Docker) | Highest | none |
| IRI-190 | Agent: model from the listener's command line when `/v1/models` gives none (local extraction, no command line leaves the node) | High | IRI-189 |
| IRI-191 | Hub + web: provenance-first ownership; external engines are not auto-adopted; explicit **Adopt**; "started outside Irori" tag; ADR | High | IRI-189 |

**IRI-189 acceptance**
- An engine Irori started inside a scope unit reads `origin: irori` with that setup's id.
- A daemonized Docker engine reads `irori` through the recorded identity.
- A hand-started engine on the same port reads `external`, even with the same model.
- A restart by hand (new pid or inode) flips the verdict to `external`.
- The fd scan runs only when the socket inode changes; a unit test uses fixture procfs trees.
- No command line or environment is sent to the hub; a schema test checks this.
- A non-root agent, or an unresolvable listener, reads `unknown`.

**IRI-190 acceptance**
- A 401 vLLM, llama.cpp or sglang engine reports its model from the command line (fixture tests per engine).
- An `--api-key` value never appears in the snapshot, the logs or the hub.
- A Docker `-p` listener is resolved through the container's arguments, or reads `null`.

**IRI-191 acceptance**
- The operator's scenario: GLM stopped through Irori, DeepSeek started by hand. The DeepSeek setup reads "stopped · external engine serving DeepSeek-V4.1-Flash-1017"; GLM reads stopped; **Adopt** makes DeepSeek running; Start on GLM is refused with "external engine on :8081".
- An Irori-started engine is never attributed to a sibling, whatever the model ids say.
- With `origin: unknown`, behaviour equals IRI-187.
- ADR written: it amends ADR-0027 decision 1 for agents that report provenance.

**Deploy:** agent bundle plus hub and web. No migration (the recorded identity lives in the agent's `setups.json` driver record). An older agent reports no `origin`, which falls back to IRI-187.

## Risks and open questions

1. **Should an external engine be adopted automatically?** Proposed default: no; offer an explicit **Adopt** button. This reverses the IR-151/IRI-187 auto-adoption for hand-started engines, but keeps it for Irori's own daemonized ones, which provenance now proves.
2. **What does Stop do on an adopted external engine?** Proposed default: run the setup's stop script, as now, and say so in the confirmation ("this engine was started outside Irori; its stop script will be run").
3. **Docker.** Whether the Docker socket is available on the DGX nodes is unverified. Without it, `-p` engines get no model from the command line (they keep the token loan) but still get provenance.
4. **Cost.** The fd scan is O(processes × fds). Running it only when the inode changes keeps it rare.
5. **The token loan (IRI-188).** Keep it, since metrics still need a token. Revisit once the command-line model is live.

## Overlap findings

- Jira `IR`, open issues matching provenance, external engine, hand-started, listener or cmdline: **none**.
- Builds on IR-303 (IRI-186/187/188), ADR-0017 (scope units), ADR-0026/0027 (tokens, ownership), and IR-151 (daemonized recipes).
