# Branch: fix/iri-183-register-store-name

## Business context

On 2026-11-29 every Register on DGX-4 failed with "has no active NAS model" for models that are in the store. Register sent modelctl the Hugging Face repository id of the cache entry. modelctl finds an id by listing the store's symlinks, and the Sparks' SMB mount shows those as directories, so it found nothing. The same would happen on any Spark.

## What changed

### IR-299 / IRI-183: Register and Resume transfer send the store name

- The node page looks the cache entry's repository up in the node's own list of store models and sends that model's name. modelctl 0.25.1 and newer resolve a name without the link.
- The unregistered row shows the store model it matched.
- When several store models share one repository, the row has one action per model.
- When the node's list of store models has no model for the repository, the row says so, suggests a refresh, and has no action.
- After a job that still carried a repository id succeeds, the hub no longer records that id as a model on the node.

## Business rules and constraints

- Only the operator decides which store model a cache entry is when several share its repository. modelctl verifies the choice and refuses a mismatch.
- Repositories are compared without regard to case.
- When the node reports no store models, the page sends the repository id as it did before.

## Edge cases handled

- A node without a store, or one whose store read returned nothing, keeps the previous behaviour.
- Reports from older agents render as before.

## Integration impact

- No API shape change. `register-local` and `sync-local` are documented as taking a store name in `name`.
- Web and hub only. No agent bundle and no schema change.

## Out of scope and follow-ups

- modelctl's own lookup of a repository id on a mount that hides links (modelctl repository).
- Rewriting a repository id sent by a direct API caller.

## Verification

- `IRORI_TEST_DATABASE_URL=… pnpm test` (Docker Postgres 17): core 163, proxy 24, db 16, web 630, agent 414, server 583 passed (2026-11-29). `pnpm build` passed.
- Not yet verified on dev: Register on DGX-4 needs a deploy.

## Changelog

- 2026-11-29: Register and Resume transfer send the store name; one action per store model; no node-model record for a repository id.
