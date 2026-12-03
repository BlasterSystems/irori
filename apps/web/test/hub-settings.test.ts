import { expect, it } from "vitest";
import appSource from "../src/App.vue?raw";
import pageSource from "../src/components/SettingsView.vue?raw";
import hubSource from "../src/components/settings/HubAccessSection.vue?raw";
import timezoneSource from "../src/components/settings/TimezoneSection.vue?raw";

/**
 * IR-362: the gear is a link to the settings page; the old modal is gone.
 * The token keeps its write-only + tri-state contract (blank keeps, clear
 * sends null).
 */
it("App.vue exposes the topbar gear as a link to the settings page", () => {
  for (const token of ['href="#/settings"', 'aria-label="Hub settings"']) {
    expect(appSource).toContain(token);
  }
  expect(appSource).not.toContain("HubSettingsModal");
  expect(appSource).not.toContain("hubSettingsOpen");
  // The v1.1 shell has no footer; the gear sits before the theme toggle.
  expect(appSource).not.toContain("<footer");
  expect(appSource.indexOf('aria-label="Hub settings"')).toBeLessThan(appSource.indexOf('aria-label="Toggle theme"'));
});

it("SettingsView keeps the section rail and audit deep link", () => {
  for (const token of [
    "Settings",
    "SETTINGS_SECTIONS",
    'v-for="entry in SETTINGS_SECTIONS"',
    "settingsHash(entry.id)",
    "auditDomainHash('settings')",
    "Audit log",
  ]) {
    expect(pageSource).toContain(token);
  }
});

it("HubAccessSection keeps the token write-only and tri-state", () => {
  for (const token of ['type="password"', "Leave blank to keep the current value", "submitToken(null)", "putHfToken", "Clear token", "Save token"]) {
    expect(hubSource).toContain(token);
  }
  // Write-only: the input binds only the local ref — no server-derived value.
  expect(hubSource).toContain('v-model="token"');
  expect(hubSource).not.toMatch(/:value="(token|configured)/);
});

it("TimezoneSection edits the hub timezone, defaulting to UTC (IR-359)", () => {
  for (const token of ["Timezone", 'list="hub-timezone-options"', "putHubTimezone", "fetchHubTimezone", "Save timezone", '["UTC",']) {
    expect(timezoneSource).toContain(token);
  }
});
