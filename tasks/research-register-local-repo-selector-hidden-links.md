# Research: Register fails with "has no active NAS model" for models that are in the store

## Tracker target

Jira project **IR** (local task id `IRI-<n>`), resolved from `AGENTS.md`
(task convention) and recent commit subjects (`IR-298 / IRI-182`). Reached
through the project `mcp-atlassian` server. Next free local id: **IRI-183**.

**Ticket (created 2026-11-29):** IRI-183 is
[IR-299](https://blastersystems.atlassian.net/browse/IR-299), a Bug, priority
High, no epic.

## Summary

On 2026-11-29 at 07:19-07:20, three `register-local` jobs on DGX-4 failed in
under 0.3 s with:

    modelctl: Hugging Face repository '<org>/<repo>' has no active NAS model;
    run 'modelctl list' to see active model names

for `incoai/GLM-5.3-Flash-DFlash2` and
`Mia-AiLab/GLM-5.3-Flash-EXL3-4bpw-TensorFold`. Both models **are** active in
the store.

Cause: Irori's Register button sends the **repository id** as the job's
`name`. modelctl turns a repository id into a store name by listing the
store, and that listing counts only entries that are real symlinks. On the
Sparks' SMB mount every store link shows as a directory, so the listing is
empty and every repository id is "not in the store". modelctl 0.25.1 fixed
this mount problem for `register-local` and `sync-local` **only when they
are given the store name**.

It is not specific to DGX-4. It fails on any Spark that has an unregistered
cache entry; DGX-4 is where Register was clicked. DGX-3 has the same
unregistered `incoai/GLM-5.3-Flash-DFlash2` today and would fail the same way.

**Workaround now** (on DGX-4, as `piresbruno`): pass the store name.

    modelctl register-local glm-5.3-flash-dflash2 --source-root /mnt/nas
    modelctl register-local GLM-5.3-Flash-EXL3-4bpw-TensorFold --source-root /mnt/nas

## Current state (evidence)

Observed on 2026-11-29 against the dev hub (`dev-0.7.0-39`).

- **Failed jobs (`GET /api/v1/jobs`):** `1c3a4661…` and `e3179535…` /
  `3c782944…`, node DGX-4 (`ce3a2638`), kind `register-local`, params
  `{"name":"incoai/GLM-5.3-Flash-DFlash2","user":"piresbruno"}` and
  `{"name":"Mia-AiLab/GLM-5.3-Flash-EXL3-4bpw-TensorFold","user":"piresbruno"}`,
  exit 1, 0.13-0.2 s each.
- **Both repositories are in the store** (NAS node inventory, 84 models, 0
  hidden links): `glm-5.3-flash-dflash2` is `incoai/GLM-5.3-Flash-DFlash2`,
  and `GLM-5.3-Flash-EXL3-4bpw-TensorFold` is
  `Mia-AiLab/GLM-5.3-Flash-EXL3-4bpw-TensorFold`.
- **The Sparks see no store links:** DGX-1 and DGX-3 report
  `unlinkedActive` = 84 of 84 with the SMB warning. DGX-2 reads the store
  from `catalog.json` (`source: "catalog"`), so its link state is unknown.
  DGX-4's cached report was empty at the time of reading (dropped when the
  jobs settled). All Sparks mount the same share
  (`tasks/research-sync-local-smb-symlinks.md`).
- **modelctl is 0.26.0** for every cache user on DGX-1, DGX-2, DGX-3 and the
  NAS, so the 0.25.1 fix is installed.
- **The web sends the repository id:** `registerRequestFor(repo, user)`
  returns `params: { name: repo, user }` (`apps/web/src/inventory.ts:130-132`),
  called from the orphan row's Register button
  (`apps/web/src/components/NodeDetail.vue:781-791`, `:1317-1323`). The orphan
  id is derived from the `models--ORG--REPO` directory name
  (`apps/agent/src/inventory.ts:333-339`).
- **The agent passes it through unchanged:**
  `["register-local", name, "--source-root", root]`
  (`apps/agent/src/modelctl.ts:553-573`).
- **modelctl resolves a repository id by listing:** `register_local` calls
  `resolve_active_name` (`modelctl/src/modelctl/operations.py:872-889`). A
  selector without `/` is returned as is. One with `/` is matched against
  `list_active_models` (`:830-849`), which skips every entry where
  `reference.is_symlink()` is false (`:434-436`). The 0.25.1 changelog says so:
  "Store mutations and `list` are unchanged: they still require a real
  symlink" (`modelctl/CHANGELOG.md`, 0.25.1).
- **Reproduced locally** with modelctl's own test helpers (`_demo_store`,
  `_hide_active_symlink`, at modelctl `97520bc`, v0.26.0): on a store whose
  link is hidden, `register_local(nas, cache, "demo", dry_run=True)` returns
  `verified=True`, and `register_local(nas, cache, "org/demo", dry_run=True)`
  raises `Hugging Face repository 'org/demo' has no active NAS model`.
- **Not run:** the two workaround commands on DGX-4. The workstation has no
  ssh access to it.

## Gap analysis

1. **Register sends a repository id where a store name is needed.** It works
   only where the store's links are visible, which today is the NAS node alone.
2. **Resume transfer has the same defect.** `resumeRequestFor` sends
   `sync-local` with `name: repo` (`apps/web/src/inventory.ts:152-154`), and
   `sync_local` uses the same `resolve_active_name`
   (`modelctl/src/modelctl/operations.py:852-869`). The agent's pre-check skips
   repository ids (`apps/agent/src/sync-preflight.ts:68-70`), so nothing
   catches it before modelctl.
3. **A successful Register records the wrong name.** On success the hub
   inserts a `node_models` row with `model: params.name`
   (`apps/server/src/jobs-service.ts:742-748`). For Register that is the
   repository id, while every other row uses the store name.
   `[INFERENCE]` the wrong row then misleads placement until the next
   inventory reconciliation; not observed, since no Register has succeeded
   in the retained history.
4. **Register is offered when it can't work.** A cache entry whose repository
   isn't in the store at all gets the same button and the same error.
5. **One repository can have several store names.** Three do today:
   `meta-models/Muse-Glimmer-30B-GGUF` (3 names),
   `prithivMLmods/VibeThinker-3B-GGUF` (2) and
   `unsloth/diffusiongemma-26b-a4b-it-GGUF` (2). For these modelctl refuses a
   repository id on any mount ("is active under multiple model names").
6. **modelctl's repository lookup ignores hidden links** (other repository).

## Proposed design

**Decision: Irori always dispatches the store name, never the repository
id, for Register and Resume.**

- **Web:** resolve the orphan's repository against the node's own store view
  (`report.store.models[].repository`, compared without case, as the orphan
  scan already does at `apps/agent/src/inventory.ts:393-397`).
  - One match: send `name: <store name>`. The row shows the store name next
    to the repository.
  - Several matches: one action per store name ("Register as …").
  - No match, store view known: no Register or Resume button; the row says
    the repository isn't in the store.
  - Store view unknown (no store on the node, or the read failed): keep
    today's behaviour and send the repository id.
- **Hub:** no change to dispatch. The `node_models` row becomes correct
  because `params.name` is now the store name. A job that still carries a
  repository id (contains `/`) writes no row.
- **Agent:** no change. The sync pre-check now receives a name and so checks
  the entry.

No schema change, no new job kind, no change to what a hub request can
execute, so ADR-0012 stands and **no ADR is needed**.

**Rejected alternatives:**

- **Fix it only in modelctl** (make `resolve_active_name` accept hidden
  links through the journal). It is the right fix for CLI users, and is
  proposed below as a follow-up, but it needs a release and a pin bump, and
  it doesn't fix gaps 3, 4 or 5.
- **Resolve in the agent.** The agent would need a store read inside the
  synchronous command builder, and the several-names case still needs a
  choice the agent can't make.
- **Resolve in the hub at dispatch.** It protects direct API callers, but
  the hub's cached inventory can be empty (as DGX-4's was), and the choice
  between several names belongs in the UI.

**Follow-up outside IR (modelctl repository, optional):**
`resolve_active_name` matches a repository id against entries that are
directories too, using the same journal check 0.25.1 added for names.

## Phased delivery plan

One ticket, no epic.

**IRI-183: Register and Resume send the store name, so they work when the
mount hides the store's links** (Bug, priority High: Register fails on
every Spark).

Done when:

1. Web tests: an orphan whose repository has one store match produces
   `register-local` / `sync-local` params with the store name; several
   matches produce one request per name; no match with a known store view
   produces no request and a "not in the store" state; an unknown store view
   still sends the repository id.
2. Node page: the unregistered row shows the store name, one action per name
   when there are several, and no action when the repository isn't in the store.
3. Server test: a succeeded `register-local` writes `node_models` with the
   store name, and writes nothing when `name` is a repository id.
4. `docs/API.md` states that `register-local` and `sync-local` take a store
   name; `CHANGELOG.md` has the fix.
5. On dev: Register for `incoai/GLM-5.3-Flash-DFlash2` on DGX-4 succeeds and
   the model appears in the `piresbruno` cache.

Deploy-affecting: web and hub only, no agent bundle, no schema change.
Rollback is a plain revert.

## Risks and open questions

1. **Several store names for one cache entry.** Proposed default: one
   "Register as <name>" action per store name, no automatic pick. modelctl
   verifies each against the cache and refuses a mismatch.
2. **No store match.** Proposed default: hide the action and show "not in
   the store". The alternative is a disabled button with a tooltip.
3. **Stale store view.** If the node's report predates a new store model,
   the row reads "not in the store" until a refresh. Proposed default:
   accept it; the Refresh button is on the same card.
4. **modelctl follow-up.** Proposed default: file it in the modelctl
   repository, not in IR, and don't block IRI-183 on it.

## Overlap findings

- No open epic in IR, and no open ticket on Register, unregistered entries
  or orphans (JQL text search, 2026-11-29).
- **IR-291** (IRI-175, Done) raised the pin to modelctl 0.25.1, which fixed
  hidden links for names and left repository ids uncovered. This ticket
  closes that remainder on the Irori side.
- **IR-104** (Register) and **IR-133** (orphan states, Resume) introduced
  the two requests that send a repository id. Both are Done.
