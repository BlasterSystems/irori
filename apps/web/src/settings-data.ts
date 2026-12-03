/**
 * IR-362: settings-page routing and form helpers. The settings surface is a
 * page (`#/settings/<section>`) so the rail is deep-linkable and the browser
 * back button works; the parser keeps unknown sections on the hub section.
 */

export const SETTINGS_SECTIONS = [
  { id: "hub", label: "Hub access" },
  { id: "cadence", label: "Snapshot cadence" },
  { id: "timezone", label: "Timezone" },
  { id: "costs", label: "Costs" },
  { id: "webhooks", label: "Alert webhooks" },
] as const;

export type SettingsSection = (typeof SETTINGS_SECTIONS)[number]["id"];

export function isSettingsSection(value: string | undefined | null): value is SettingsSection {
  return value === "hub" || value === "cadence" || value === "timezone" || value === "costs" || value === "webhooks";
}

/** Parse `#/settings` or `#/settings/<section>`; anything else is the hub. */
export function parseSettingsSection(path: string): SettingsSection {
  const raw = path.startsWith("#") ? path.slice(1) : path;
  const match = /^\/settings(?:\/([^/?#]+))?(?:[?#].*)?\/?$/.exec(raw);
  return isSettingsSection(match?.[1]) ? match[1] : "hub";
}

export function settingsHash(section: SettingsSection): string {
  return `#/settings/${section}`;
}

/** Energy price: positive (0 is meaningless, matching the server schema). */
export function parsePrice(raw: string, min: number, max: number): number | null {
  const value = Number(raw);
  return Number.isFinite(value) && value > min && value <= max ? value : null;
}

/** Token prices are non-negative (zero is a valid free tier); blank is invalid. */
export function parseTokenPrice(raw: string | number, max = 1000): number | null {
  const text = String(raw).trim();
  if (text === "") return null;
  const value = Number(text);
  return Number.isFinite(value) && value >= 0 && value <= max ? value : null;
}
