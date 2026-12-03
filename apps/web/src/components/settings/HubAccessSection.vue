<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";
import { fetchHfTokenStatus, putHfToken } from "../../api";

/** IRI-019: the token is write-only and tri-state (blank keeps, null clears). */
const configured = ref<boolean | null>(null);
const token = ref("");
const busy = ref(false);
const error = ref<string | null>(null);
const saved = ref(false);
let savedTimer: ReturnType<typeof setTimeout> | undefined;

function flashSaved(): void {
  saved.value = true;
  if (savedTimer !== undefined) clearTimeout(savedTimer);
  savedTimer = setTimeout(() => (saved.value = false), 2000);
}

async function submitToken(value: string | null): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  error.value = null;
  try {
    await putHfToken(value);
    configured.value = value !== null;
    token.value = "";
    flashSaved();
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    busy.value = false;
  }
}

onMounted(async () => {
  try {
    configured.value = await fetchHfTokenStatus();
  } catch (err) {
    // A failed presence check must not block entering a token.
    error.value = err instanceof Error ? err.message : String(err);
  }
});

onBeforeUnmount(() => {
  if (savedTimer !== undefined) clearTimeout(savedTimer);
});
</script>

<template>
  <section class="card" aria-labelledby="settings-hub">
    <div class="card__head">
      <div>
        <h2 id="settings-hub">Hub access</h2>
        <p class="stat__sub">Global credential for gated Hugging Face downloads and the quants listing.</p>
      </div>
      <span class="chip" :class="configured === true ? 'chip--ok' : 'chip--muted'">
        {{ configured === null ? "checking…" : configured ? "token configured" : "no token" }}
      </span>
    </div>
    <div class="card__body stack">
      <p v-if="error" class="banner banner--warn" role="alert">{{ error }}</p>
      <div class="bs-field bs-field--mono">
        <label class="bs-field__label" for="hf-token">Hugging Face token</label>
        <div class="bs-field__box">
          <input
            id="hf-token"
            v-model="token"
            type="password"
            autocomplete="new-password"
            spellcheck="false"
            class="bs-field__input"
            placeholder="hf_…"
          />
        </div>
        <p class="bs-field__hint">
          <template v-if="configured === true">A token is configured. </template>
          Leave blank to keep the current value; the hub never returns the token.
        </p>
      </div>
      <div class="row">
        <button class="btn btn--secondary btn--sm" type="button" :disabled="busy || token.trim() === ''" @click="submitToken(token.trim())">
          {{ busy ? "Saving…" : "Save token" }}
        </button>
        <button v-if="configured !== false" class="bs-link bs-link--thread" type="button" :disabled="busy" @click="submitToken(null)">
          Clear token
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
