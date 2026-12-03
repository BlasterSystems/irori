<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";
import { fetchCadenceMs, putCadenceMs } from "../../api";
import { serverCadenceMs } from "../../version";

/** IR-87: snapshot cadence in seconds (the setting is stored in ms). */
const cadenceSec = ref<number | null>(null);
const busy = ref(false);
const error = ref<string | null>(null);
const saved = ref(false);
let savedTimer: ReturnType<typeof setTimeout> | undefined;

function flashSaved(): void {
  saved.value = true;
  if (savedTimer !== undefined) clearTimeout(savedTimer);
  savedTimer = setTimeout(() => (saved.value = false), 2000);
}

async function saveCadence(): Promise<void> {
  if (busy.value || cadenceSec.value === null) return;
  const ms = Math.round(cadenceSec.value * 1000);
  busy.value = true;
  error.value = null;
  try {
    await putCadenceMs(ms);
    serverCadenceMs.value = ms; // the sidebar status reflects the change without a reload
    flashSaved();
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    busy.value = false;
  }
}

onMounted(async () => {
  try {
    const ms = await fetchCadenceMs();
    if (ms !== null) cadenceSec.value = Math.round(ms / 1000);
  } catch {
    // Older hub without the route — leave the field empty and the save disabled.
  }
});

onBeforeUnmount(() => {
  if (savedTimer !== undefined) clearTimeout(savedTimer);
});
</script>

<template>
  <section class="card" aria-labelledby="settings-cadence">
    <div class="card__head">
      <div>
        <h2 id="settings-cadence">Snapshot cadence</h2>
        <p class="stat__sub">How often every agent samples hardware and LLM ports.</p>
      </div>
      <span class="chip chip--muted">applies live</span>
    </div>
    <div class="card__body stack">
      <p v-if="error" class="banner banner--warn" role="alert">{{ error }}</p>
      <div class="bs-field bs-field--mono">
        <label class="bs-field__label" for="cadence-sec">Seconds per snapshot</label>
        <div class="bs-field__box">
          <input id="cadence-sec" v-model.number="cadenceSec" type="number" min="1" max="60" step="1" class="bs-field__input" />
        </div>
        <p class="bs-field__hint">Default 2 s. Online agents pick the new cadence up without reconnecting.</p>
      </div>
      <div class="row">
        <button
          class="btn btn--secondary btn--sm"
          type="button"
          :disabled="busy || cadenceSec === null || cadenceSec < 1 || cadenceSec > 60"
          @click="saveCadence"
        >
          {{ busy ? "Saving…" : "Save cadence" }}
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
