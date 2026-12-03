<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import { fetchHealthRules, putHealthRule } from "../../api";
import type { HealthRule } from "@irori/core";

/**
 * IR-241 / IR-365: per-rule webhook channels. The URL is write-only — the
 * wire never echoes it, so a row can only say whether a channel is set.
 * Rows are two-line by design: identity on line one, state and actions on
 * line two, so a long URL can never widen the page.
 */

const rules = ref<HealthRule[]>([]);
const loading = ref(true);
const loadError = ref(false);
const error = ref<string | null>(null);
const editingId = ref<string | null>(null);
const editUrl = ref("");
const busyId = ref<string | null>(null);
const savedId = ref<string | null>(null);
const confirmClearId = ref<string | null>(null);
const showAll = ref(false);

let savedTimer: ReturnType<typeof setTimeout> | undefined;
let clearTimer: ReturnType<typeof setTimeout> | undefined;

const visibleRules = computed(() => (showAll.value ? rules.value : rules.value.slice(0, 8)));
const hiddenCount = computed(() => Math.max(0, rules.value.length - 8));

function flashSaved(id: string): void {
  savedId.value = id;
  if (savedTimer !== undefined) clearTimeout(savedTimer);
  savedTimer = setTimeout(() => (savedId.value = null), 2000);
}

function resetClear(): void {
  confirmClearId.value = null;
  if (clearTimer !== undefined) clearTimeout(clearTimer);
}

function requestClear(rule: HealthRule): void {
  if (busyId.value !== null) return;
  if (confirmClearId.value !== rule.id) {
    confirmClearId.value = rule.id;
    if (clearTimer !== undefined) clearTimeout(clearTimer);
    clearTimer = setTimeout(() => (confirmClearId.value = null), 5000);
    return;
  }
  void clearRule(rule);
}

function focusTrigger(ruleId: string): void {
  void nextTick(() => document.getElementById(`webhook-trigger-${ruleId}`)?.focus());
}

function focusEditor(ruleId: string): void {
  void nextTick(() => document.getElementById(`webhook-url-${ruleId}`)?.focus());
}

function startEdit(rule: HealthRule): void {
  if (busyId.value !== null) return;
  editingId.value = rule.id;
  editUrl.value = "";
  resetClear();
  focusEditor(rule.id);
}

function cancelEdit(ruleId: string): void {
  editingId.value = null;
  editUrl.value = "";
  focusTrigger(ruleId);
}

function replaceRule(next: HealthRule): void {
  const index = rules.value.findIndex((rule) => rule.id === next.id);
  if (index >= 0) rules.value.splice(index, 1, next);
}

async function saveRule(rule: HealthRule): Promise<void> {
  const url = editUrl.value.trim();
  if (url === "" || busyId.value !== null) return;
  busyId.value = rule.id;
  error.value = null;
  try {
    const next = await putHealthRule(rule.id, { webhookUrl: url });
    replaceRule(next);
    editingId.value = null;
    editUrl.value = "";
    flashSaved(rule.id);
    focusTrigger(rule.id);
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    busyId.value = null;
  }
}

async function clearRule(rule: HealthRule): Promise<void> {
  busyId.value = rule.id;
  error.value = null;
  try {
    const next = await putHealthRule(rule.id, { webhookUrl: null });
    replaceRule(next);
    flashSaved(rule.id);
    focusTrigger(rule.id);
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    busyId.value = null;
    resetClear();
  }
}

onMounted(async () => {
  try {
    rules.value = await fetchHealthRules();
  } catch (err) {
    // Older hub without the route or DB down — the section stays empty.
    loadError.value = true;
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    loading.value = false;
  }
});

onBeforeUnmount(() => {
  if (savedTimer !== undefined) clearTimeout(savedTimer);
  if (clearTimer !== undefined) clearTimeout(clearTimer);
});
</script>

<template>
  <section class="card" aria-labelledby="settings-webhooks">
    <div class="card__head">
      <div>
        <h2 id="settings-webhooks">Alert webhooks</h2>
        <p class="stat__sub">Per-rule POST channels. Stored encrypted; the URL is never echoed back.</p>
      </div>
      <span class="chip" :class="loadError ? 'chip--warn' : 'chip--muted'">{{ loadError ? "unavailable" : `${rules.length} rules` }}</span>
    </div>
    <div class="card__body">
      <p v-if="error" class="banner banner--warn" role="alert">{{ error }}</p>
      <p v-if="loading" class="stat__sub">Loading rules…</p>
      <p v-else-if="!error && rules.length === 0" class="stat__sub">No health rules yet.</p>

      <ul v-else class="wh-list">
        <li v-for="rule in visibleRules" :key="rule.id" class="wh-row" :class="{ 'is-editing': editingId === rule.id }" :aria-busy="busyId === rule.id ? 'true' : undefined">
          <div class="wh-row__top">
            <span class="wh-row__name">{{ rule.name }}</span>
            <span class="chip" :class="rule.hasWebhook ? 'chip--ok' : 'chip--muted'">{{ rule.hasWebhook ? "webhook on" : "no webhook" }}</span>
          </div>
          <div class="wh-row__bottom">
            <span class="wh-row__state">{{ rule.hasWebhook ? "Configured — URL hidden" : "No webhook configured" }}</span>
            <span class="wh-row__actions">
              <button
                :id="'webhook-trigger-' + rule.id"
                class="bs-link bs-link--thread"
                type="button"
                :aria-expanded="editingId === rule.id"
                :aria-controls="'webhook-editor-' + rule.id"
                :disabled="busyId !== null"
                @click="editingId === rule.id ? cancelEdit(rule.id) : startEdit(rule)"
              >
                {{ editingId === rule.id ? "Close editor" : rule.hasWebhook ? "Replace" : "Set webhook" }}
              </button>
              <button
                v-if="rule.hasWebhook && editingId !== rule.id"
                class="bs-link"
                :class="{ 'bs-link--thread': confirmClearId === rule.id }"
                type="button"
                :disabled="busyId !== null"
                @click="requestClear(rule)"
              >
                {{ confirmClearId === rule.id ? "Confirm clear" : "Clear" }}
              </button>
              <span v-if="savedId === rule.id" class="stat__sub" role="status" aria-live="polite">saved</span>
            </span>
          </div>
          <form
            v-if="editingId === rule.id"
            :id="'webhook-editor-' + rule.id"
            class="wh-edit"
            @submit.prevent="saveRule(rule)"
            @keydown.esc.prevent="cancelEdit(rule.id)"
          >
            <input
              :id="'webhook-url-' + rule.id"
              v-model="editUrl"
              type="url"
              class="input mono"
              spellcheck="false"
              :aria-label="'Webhook URL for ' + rule.name"
              :placeholder="'https://… — POSTs on ' + rule.name.toLowerCase() + ' transitions'"
              :disabled="busyId === rule.id"
            />
            <button class="btn btn--secondary btn--sm" type="submit" :disabled="busyId !== null || editUrl.trim() === ''">Save</button>
            <button class="bs-link" type="button" :disabled="busyId === rule.id" @click="cancelEdit(rule.id)">Cancel</button>
          </form>
        </li>
      </ul>

      <button v-if="rules.length > 8" class="bs-link wh-more" type="button" @click="showAll = !showAll">
        {{ showAll ? "Show fewer" : `Show all ${rules.length} rules` }}
      </button>
      <p v-if="hiddenCount > 0 && !showAll" class="stat__sub">{{ hiddenCount }} more rules hidden.</p>

      <p class="stat__sub wh-note">
        POSTs <code>{&nbsp;rule, metric, severity, state, nodeId, summary, observed, at&nbsp;}</code> when a rule opens (and always on clear), cooldown-bounded.
        Out of scope by design: test-fire, multiple channels.
      </p>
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
.wh-list {
  margin: 0;
  padding: 0;
  list-style: none;
}
.wh-row {
  display: grid;
  gap: 4px;
  padding: 12px 0;
  border-bottom: 1px solid var(--border);
}
.wh-row:last-child {
  border-bottom: 0;
}
.wh-row__top {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}
.wh-row__name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--ink);
  font-size: var(--fs-ui);
}
.wh-row__bottom {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-width: 0;
  flex-wrap: wrap;
}
.wh-row__state {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--faint);
  font-family: var(--font-mono);
  font-size: var(--fs-label-sm);
}
.wh-row__actions {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.wh-edit {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto auto;
  gap: 8px;
  align-items: center;
  padding-top: 4px;
}
.wh-more {
  margin-top: 8px;
}
.wh-note {
  margin-top: 14px;
  max-width: 70ch;
}
</style>
