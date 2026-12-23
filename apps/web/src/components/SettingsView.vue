<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { auditDomainHash } from "../audit-data";
import { live } from "../live";
import { SETTINGS_SECTIONS, settingsHash, type SettingsSection } from "../settings-data";
import HubAccessSection from "./settings/HubAccessSection.vue";
import CadenceSection from "./settings/CadenceSection.vue";
import TimezoneSection from "./settings/TimezoneSection.vue";
import CostsSection from "./settings/CostsSection.vue";
import WebhooksSection from "./settings/WebhooksSection.vue";

/**
 * IR-362 (Option B): settings are a page, not a modal. The rail is the
 * section map; the URL carries the section so the browser back button and
 * deep links work. The page uses the app's normal document scroll, so no
 * dialog height contract can clip it.
 */
const props = defineProps<{ section: SettingsSection }>();
const heading = ref<HTMLElement | null>(null);
const { hubReady } = live;

function focusHeading(): void {
  void nextTick(() => {
    heading.value?.focus();
    window.scrollTo({ top: 0 });
  });
}

function canonicalize(): void {
  if (location.hash !== settingsHash(props.section)) {
    history.replaceState(null, "", settingsHash(props.section));
  }
}

onMounted(() => {
  document.title = "Settings · Irori";
  canonicalize();
  focusHeading();
});

watch(
  () => props.section,
  () => {
    document.title = "Settings · Irori";
    canonicalize();
    focusHeading();
  },
);

onBeforeUnmount(() => {
  document.title = "Irori";
});
</script>

<template>
  <div class="settings-page">
    <div class="pagehead">
      <div>
        <h1 ref="heading" tabindex="-1">Settings</h1>
        <p>Changes apply immediately — no restart. Every mutation is audited.</p>
      </div>
      <span class="chip chip--muted">Applied immediately</span>
    </div>

    <div class="settings-layout">
      <nav class="settings-rail" aria-label="Settings sections">
        <span class="settings-rail__label">Sections</span>
        <a
          v-for="entry in SETTINGS_SECTIONS"
          :key="entry.id"
          :href="settingsHash(entry.id)"
          :aria-current="entry.id === section ? 'page' : undefined"
        >
          {{ entry.label }}
        </a>
        <a :href="auditDomainHash('settings')" class="settings-rail__audit">Audit log ↗</a>
      </nav>

      <div class="settings-pane">
        <template v-if="hubReady">
          <HubAccessSection v-if="section === 'hub'" />
          <CadenceSection v-else-if="section === 'cadence'" />
          <TimezoneSection v-else-if="section === 'timezone'" />
          <CostsSection v-else-if="section === 'costs'" />
          <WebhooksSection v-else />
        </template>
        <section v-else class="card" aria-label="Settings unavailable">
          <div class="card__body">
            <p class="stat__sub">Hub settings are unavailable until the hub is ready — see the status banner above.</p>
          </div>
        </section>
      </div>
    </div>
  </div>
</template>

<style scoped>
.settings-page {
  min-width: 0;
}
.pagehead h1:focus {
  outline: none;
}
.pagehead h1:focus-visible {
  outline: 2px solid var(--thread);
  outline-offset: 4px;
  border-radius: 2px;
}
.settings-layout {
  display: grid;
  grid-template-columns: 200px minmax(0, 1fr);
  gap: var(--space-5);
  align-items: start;
}
.settings-rail {
  position: sticky;
  top: calc(var(--topbar-h, 60px) + var(--space-3));
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.settings-rail__label {
  padding: 0 10px 8px;
  font-family: var(--font-mono);
  font-size: var(--fs-label-sm);
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: var(--faint);
}
.settings-rail a {
  display: flex;
  align-items: center;
  min-height: 44px;
  padding: 0 10px;
  border-radius: var(--radius-control);
  color: var(--ink-2);
  text-decoration: none;
  font-size: var(--fs-ui);
}
.settings-rail a:hover {
  background: var(--surface-2);
  color: var(--ink);
}
.settings-rail a[aria-current="page"] {
  background: var(--surface-2);
  color: var(--ink);
  box-shadow: inset 2px 0 var(--thread);
}
.settings-rail__audit {
  margin-top: var(--space-2);
  border-top: 1px solid var(--border);
  border-radius: 0;
}
.settings-pane {
  min-width: 0;
}
@media (pointer: coarse) {
  .settings-page :deep(.btn),
  .settings-page :deep(.bs-link) {
    min-height: var(--hit-min);
  }
  .settings-page :deep(.bs-link) {
    padding-inline: 4px;
  }
}
@media (max-width: 860px) {
  .settings-layout {
    grid-template-columns: minmax(0, 1fr);
    gap: var(--space-4);
  }
  .settings-rail {
    position: static;
    flex-direction: row;
    overflow-x: auto;
    padding-bottom: 4px;
    scrollbar-width: thin;
  }
  .settings-rail__label {
    display: none;
  }
  .settings-rail a {
    flex: none;
    white-space: nowrap;
  }
  .settings-rail__audit {
    margin-top: 0;
    border-top: 0;
  }
}
</style>
