import { z } from "zod";
import { compareVersions } from "./version.js";

/**
 * Modelctl pin (IR-105): the hub-pinned modelctl version agents converge to.
 * Persisted as a settings row (apps/server/src/modelctl-pin.ts) — null means
 * "not configured": agents keep their IRORI_MODELCTL_PIN env default and no
 * auto-provisioning is dispatched. Carried to agents in config-update;
 * absent (old server) means no change, and older agents strip the field.
 */

export const MODELCTL_PIN_RE = /^\d+\.\d+\.\d+$/;

export const modelctlPinPutSchema = z.object({
  pin: z.string().regex(MODELCTL_PIN_RE, "pin must be semver (major.minor.patch)"),
});
export type ModelctlPinPut = z.infer<typeof modelctlPinPutSchema>;

/** GET response envelope (web client parses with this). */
export const modelctlPinResponseSchema = z.object({
  pin: z.string().regex(MODELCTL_PIN_RE).nullable(),
});
export type ModelctlPinResponse = z.infer<typeof modelctlPinResponseSchema>;

/**
 * IRI-175: the first modelctl whose `sync-local` works when the node sees
 * the store's `active/` links as directories (an SMB mount). It resolves the
 * object from the update journal instead of the symlink. A node known to
 * run this version or newer may sync through a hidden link.
 */
export const MODELCTL_SYNC_WITHOUT_SYMLINK = "0.25.1";

/**
 * IRI-175: does a NAS sync on this node still need the store link to be a
 * visible symlink? Not when the modelctl that will run it is known to be
 * 0.25.1 or newer. `version` is the node's REPORTED modelctl for the user
 * the sync runs as; null = unknown, and unknown still needs the link. The
 * hub pin is deliberately not used: a node can stay below the pin (failed
 * install, offline during the bump).
 */
export function syncNeedsVisibleLink(version: string | null): boolean {
  return version === null || !MODELCTL_PIN_RE.test(version) || compareVersions(version, MODELCTL_SYNC_WITHOUT_SYMLINK) < 0;
}

/**
 * IRI-175: the reported modelctl version of the user a NAS sync runs as.
 * That is the node's cache user; with none set it is the agent user, whose
 * name the hub does not know, so it is accepted only when the report leaves
 * no doubt (root, or a single user). Null = unknown.
 */
export function pickSyncModelctlVersion(users: ReadonlyArray<{ user: string; version: string | null }>, cacheUser: string | null): string | null {
  const entry = cacheUser !== null ? users.find((u) => u.user === cacheUser) : (users.find((u) => u.user === "root") ?? (users.length === 1 ? users[0] : undefined));
  return entry?.version ?? null;
}

/**
 * IRI-181 (ADR-0025): the first modelctl whose `push` accepts
 * `--transport rsyncd` (bulk data over a one-shot rsync daemon instead of
 * ssh). An older modelctl rejects the flag, so the hub sends it only to a
 * source known to run this version or newer.
 */
export const MODELCTL_PUSH_RSYNCD = "0.26.0";

/**
 * IRI-181: the transport a push job runs with. `rsyncd` only when the owner
 * switched it on AND the source's reported modelctl (for the user the push
 * runs as) is known to support it. Unknown or older = ssh. The destination
 * needs no check: modelctl falls back to ssh when the remote lacks it.
 */
export function pushTransportFor(setting: "ssh" | "rsyncd", sourceVersion: string | null): "ssh" | "rsyncd" {
  if (setting !== "rsyncd" || sourceVersion === null || !MODELCTL_PIN_RE.test(sourceVersion)) return "ssh";
  return compareVersions(sourceVersion, MODELCTL_PUSH_RSYNCD) >= 0 ? "rsyncd" : "ssh";
}
