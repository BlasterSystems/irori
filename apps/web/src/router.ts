import { parseSettingsSection, type SettingsSection } from "./settings-data";

/**
 * Tiny hash router: "#/node/:id" for the node drill-down, "#/models" for the
 * Models v2 page, "#/serve" for serving orchestration, "#/settings" for the
 * settings page, everything else is the fleet overview. vue-router is
 * deliberately not used (M1 constraint).
 */
export type Route = { view: "overview" } | { view: "node"; id: string } | { view: "models" } | { view: "serve"; recipeJob?: string | null } | { view: "benchmarks" } | { view: "analytics" } | { view: "usage" } | { view: "chats" } | { view: "audit" } | { view: "logs" } | { view: "community" } | { view: "settings"; section: SettingsSection };

export function parseHash(hash: string): Route {
  const h = hash.startsWith("#") ? hash.slice(1) : hash;
  const m = /^\/node\/([^/]+)$/.exec(h);
  const id = m?.[1];
  if (id !== undefined) {
    try {
      return { view: "node", id: decodeURIComponent(id) };
    } catch {
      // A truncated shared link (e.g. "#/node/abc%2") must not white-screen
      // the app at boot — fall back to the raw segment.
      return { view: "node", id };
    }
  }
  if (h === "/community") return { view: "community" };
  // IR-362: settings is a page, not a modal; #/settings/<section> is the
  // deep-link form. Unknown sections fall back to the hub section.
  if (h === "/settings" || h.startsWith("/settings/") || h.startsWith("/settings?")) {
    return { view: "settings", section: parseSettingsSection(h) };
  }
  if (h === "/models") return { view: "models" };
  // IR-370: the setup wizard is a page of the Serve view (ServeView reads it).
  if (h === "/serve" || h === "/serve/setup") return { view: "serve" };
  // IRI-082: a settled recipe install deep-links into the wizard pre-filled.
  if (h.startsWith("/serve?")) {
    const m2 = /recipeJob=([^&]+)/.exec(h);
    return { view: "serve", recipeJob: m2 === null ? null : decodeURIComponent(m2[1]!) };
  }
  if (h === "/benchmarks") return { view: "benchmarks" };
  if (h === "/analytics") return { view: "analytics" };
  if (h === "/usage" || h.startsWith("/usage?")) return { view: "usage" };
  if (h === "/chats" || h.startsWith("/chats?")) return { view: "chats" };
  if (h === "/audit" || h.startsWith("/audit?")) return { view: "audit" };
  if (h === "/logs" || h.startsWith("/logs?")) return { view: "logs" };
  return { view: "overview" };
}

export function analyticsHash(): string {
  return "#/analytics";
}

export function usageHash(): string {
  return "#/usage";
}

export function chatsHash(): string {
  return "#/chats";
}

export function nodeHash(id: string): string {
  return `#/node/${encodeURIComponent(id)}`;
}

export function modelsHash(): string {
  return "#/models";
}

export function serveHash(): string {
  return "#/serve";
}

/** IR-370: the full-page setup wizard. */
export function setupPageHash(): string {
  return "#/serve/setup";
}

export function benchmarksHash(): string {
  return "#/benchmarks";
}
