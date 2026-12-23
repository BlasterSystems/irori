<script setup lang="ts">
import { computed } from "vue";
import type { HubStatus } from "@irori/core";

/**
 * IR-373: one global degraded banner in the App shell, driven by the
 * store-independent `/readyz` + `hub-status` contract (never by the
 * DB-backed health findings endpoint). Reuses the HealthBanner alert row
 * idiom and the database runbook hint.
 */
const props = defineProps<{ status: HubStatus | null }>();

const degraded = computed(() => props.status !== null && !props.status.ready);
const noDatabase = computed(
  () =>
    props.status !== null &&
    (props.status.phase === "no-database" || props.status.reason === "no-database"),
);
const title = computed(() => (noDatabase.value ? "No database configured" : "Database unavailable"));
const retryText = computed(() => {
  const ms = props.status?.retryInMs ?? null;
  return ms === null ? null : `${Math.max(1, Math.round(ms / 1000))} s`;
});
const summary = computed(() => {
  const s = props.status;
  if (s === null) return "";
  if (s.phase === "no-database" || s.reason === "no-database") {
    return "The hub is running without DATABASE_URL — persistent data and actions are unavailable.";
  }
  if (s.phase === "starting") return "Hub is starting — waiting for the database…";
  if (s.phase === "migrating") {
    return s.attempt > 0 ? `Migrating the database schema (attempt ${s.attempt})…` : "Waiting for the database…";
  }
  if (s.phase === "retrying") {
    const base = s.reason === "migration-failed" ? "Migrations failed" : "Database unreachable";
    const retry = retryText.value === null ? "" : ` — retrying in ${retryText.value}`;
    const attempt = s.attempt > 0 ? ` (attempt ${s.attempt})` : "";
    return `${base}${retry}${attempt}.`;
  }
  return "Hub data is unavailable until the database returns.";
});
const hint = computed(() =>
  noDatabase.value
    ? "set DATABASE_URL and restart the hub to enable persistent data"
    : "hub data on the page may be stale until the database returns — degraded routes keep answering",
);
</script>

<template>
  <section v-if="degraded && status !== null" class="health-banner" aria-label="Hub status">
    <p class="health-banner__row banner--critical" role="alert">
      <span class="health-banner__marker" aria-hidden="true">▪</span>
      <span class="health-banner__body">
        <span class="health-banner__title">{{ title }}</span>
        <span class="stat__sub">{{ summary }}</span>
        <span class="stat__sub faint">{{ hint }}</span>
      </span>
    </p>
  </section>
</template>

<style scoped>
/* IR-373: same alert idiom as HealthBanner (IR-220) — glyph column + text
   stack on hairline rules; critical ink on the title, thread marker. */
.health-banner {
  margin-bottom: var(--space-2);
}
.health-banner__row {
  display: grid;
  grid-template-columns: 12px minmax(0, 1fr) auto;
  gap: 12px;
  align-items: start;
  padding: 10px 0;
  border-top: 1px solid var(--rule);
  font-size: var(--fs-ui);
  color: var(--ink);
}
.health-banner__row:first-child {
  border-top: 0;
  padding-top: 2px;
}
.health-banner__marker {
  margin-top: 5px;
  font-size: 12px;
  line-height: 1;
  color: var(--thread);
}
.health-banner__body {
  display: grid;
  gap: 2px;
  min-width: 0;
}
.health-banner__title {
  font-size: var(--fs-ui);
  font-weight: 500;
  line-height: 1.35;
}
.health-banner__row.banner--critical .health-banner__title {
  color: var(--thread-ink);
}
</style>
