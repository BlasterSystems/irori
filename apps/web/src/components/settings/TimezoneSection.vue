<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";
import { fetchHubTimezone, putHubTimezone } from "../../api";

/**
 * IR-359: the hub timezone the daily power schedule reads. IANA zones this
 * browser knows are offered as suggestions; free text is allowed and the
 * server validates the name.
 */
const timezoneOptions: string[] = (() => {
  const supported = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
  return ["UTC", ...supported.filter((zone) => zone !== "UTC")];
})();

const timezone = ref("");
const busy = ref(false);
const error = ref<string | null>(null);
const saved = ref(false);
let savedTimer: ReturnType<typeof setTimeout> | undefined;

async function saveTimezone(): Promise<void> {
  const value = timezone.value.trim();
  if (busy.value || value === "") return;
  busy.value = true;
  error.value = null;
  saved.value = false;
  try {
    await putHubTimezone(value);
    saved.value = true;
    if (savedTimer !== undefined) clearTimeout(savedTimer);
    savedTimer = setTimeout(() => (saved.value = false), 2000);
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    busy.value = false;
  }
}

onMounted(async () => {
  try {
    timezone.value = await fetchHubTimezone();
  } catch {
    // Older hub without the route — the field stays empty and Save disabled.
  }
});

onBeforeUnmount(() => {
  if (savedTimer !== undefined) clearTimeout(savedTimer);
});
</script>

<template>
  <section class="card" aria-labelledby="settings-timezone">
    <div class="card__head">
      <div>
        <h2 id="settings-timezone">Timezone</h2>
        <p class="stat__sub">The zone the daily power schedule's times are read in.</p>
      </div>
      <span class="chip chip--muted">default UTC</span>
    </div>
    <div class="card__body stack">
      <p v-if="error" class="banner banner--warn" role="alert">{{ error }}</p>
      <div class="bs-field bs-field--mono">
        <label class="bs-field__label" for="hub-timezone">IANA timezone</label>
        <div class="bs-field__box">
          <input
            id="hub-timezone"
            v-model="timezone"
            list="hub-timezone-options"
            class="bs-field__input"
            placeholder="UTC"
            autocomplete="off"
            spellcheck="false"
          />
          <datalist id="hub-timezone-options">
            <option v-for="zone in timezoneOptions" :key="zone" :value="zone" />
          </datalist>
        </div>
        <p class="bs-field__hint">Used by the Power panel's daily schedule. Unknown names are rejected.</p>
      </div>
      <div class="row">
        <button class="btn btn--secondary btn--sm" type="button" :disabled="busy || timezone.trim() === ''" @click="saveTimezone">
          {{ busy ? "Saving…" : "Save timezone" }}
        </button>
        <span class="stat__sub" role="status" aria-live="polite">{{ saved ? "Saved." : "" }}</span>
      </div>
    </div>
  </section>
</template>

<style scoped>
.card__head h2 {
  margin: 0;
  font-size: var(--fs-stat);
  font-weight: 600;
  letter-spacing: -0.01em;
  line-height: 1.2;
}
.card__head p {
  margin: 2px 0 0;
}
</style>
