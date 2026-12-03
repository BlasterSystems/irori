<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { fetchEnergyCost, fetchTokenCost, putEnergyCost, putTokenCost } from "../../api";
import { energyCost, tokenCost } from "../../cost-settings";
import { parsePrice, parseTokenPrice } from "../../settings-data";
import { CURRENCIES, type Currency, type EnergyCost, type TokenCost } from "@irori/core";

/**
 * IRI-025 / IR-366: energy and token costs are separate resources, so each
 * section owns its currency. One section's currency can never rewrite the
 * other's stored value.
 */

const energyPrice = ref("");
const energyCurrency = ref<Currency>("EUR");
const energyBusy = ref(false);
const energyError = ref<string | null>(null);
const energySaved = ref(false);

const tokenInputPrice = ref("");
const tokenCachedPrice = ref("");
const tokenOutputPrice = ref("");
const tokenCurrency = ref<Currency>("EUR");
const tokenBusy = ref(false);
const tokenError = ref<string | null>(null);
const tokenSaved = ref(false);

let energyTimer: ReturnType<typeof setTimeout> | undefined;
let tokenTimer: ReturnType<typeof setTimeout> | undefined;

const energyPriceValue = computed(() => parsePrice(energyPrice.value, 0, 100));
const tokenInputValue = computed(() => parseTokenPrice(tokenInputPrice.value));
const tokenCachedValue = computed(() => parseTokenPrice(tokenCachedPrice.value));
const tokenOutputValue = computed(() => parseTokenPrice(tokenOutputPrice.value));
const tokenPricesValid = computed(
  () => tokenInputValue.value !== null && tokenCachedValue.value !== null && tokenOutputValue.value !== null,
);

function flashEnergy(): void {
  energySaved.value = true;
  if (energyTimer !== undefined) clearTimeout(energyTimer);
  energyTimer = setTimeout(() => (energySaved.value = false), 2000);
}

function flashToken(): void {
  tokenSaved.value = true;
  if (tokenTimer !== undefined) clearTimeout(tokenTimer);
  tokenTimer = setTimeout(() => (tokenSaved.value = false), 2000);
}

async function saveEnergy(): Promise<void> {
  if (energyBusy.value || energyPriceValue.value === null) return;
  energyBusy.value = true;
  energyError.value = null;
  try {
    const next: EnergyCost = { pricePerKwh: energyPriceValue.value, currency: energyCurrency.value };
    await putEnergyCost(next);
    energyCost.value = next;
    flashEnergy();
  } catch (err) {
    energyError.value = err instanceof Error ? err.message : String(err);
  } finally {
    energyBusy.value = false;
  }
}

async function saveTokenCost(): Promise<void> {
  if (tokenBusy.value || !tokenPricesValid.value) return;
  tokenBusy.value = true;
  tokenError.value = null;
  try {
    const next: TokenCost = {
      input: tokenInputValue.value!,
      cached: tokenCachedValue.value!,
      output: tokenOutputValue.value!,
      currency: tokenCurrency.value,
    };
    await putTokenCost(next);
    tokenCost.value = next;
    flashToken();
  } catch (err) {
    tokenError.value = err instanceof Error ? err.message : String(err);
  } finally {
    tokenBusy.value = false;
  }
}

onMounted(async () => {
  try {
    const energy = await fetchEnergyCost();
    if (energy !== null) {
      energyPrice.value = String(energy.pricePerKwh);
      energyCurrency.value = energy.currency;
    }
  } catch {
    // Older hub without the route — the section stays empty until saved.
  }
  try {
    const token = await fetchTokenCost();
    if (token !== null) {
      tokenInputPrice.value = String(token.input);
      tokenCachedPrice.value = String(token.cached);
      tokenOutputPrice.value = String(token.output);
      tokenCurrency.value = token.currency;
    }
  } catch {
    // Same degradation contract as the energy section.
  }
});

onBeforeUnmount(() => {
  if (energyTimer !== undefined) clearTimeout(energyTimer);
  if (tokenTimer !== undefined) clearTimeout(tokenTimer);
});
</script>

<template>
  <div class="cost-stack">
    <section class="card" aria-labelledby="settings-energy">
      <div class="card__head">
        <div>
          <h2 id="settings-energy">Energy cost</h2>
          <p class="stat__sub">Used for the Overview power estimate over the selected range. Fleet-only — the NAS is excluded.</p>
        </div>
      </div>
      <div class="card__body stack">
        <p v-if="energyError" class="banner banner--warn" role="alert">{{ energyError }}</p>
        <div class="cost-row">
          <div class="bs-field bs-field--mono">
            <label class="bs-field__label" for="energy-price">Price per kWh</label>
            <div class="bs-field__box">
              <input id="energy-price" v-model="energyPrice" type="number" min="0" max="100" step="0.01" inputmode="decimal" class="bs-field__input" />
            </div>
          </div>
          <div class="bs-field bs-field--mono">
            <label class="bs-field__label" for="energy-currency">Currency</label>
            <div class="bs-field__box">
              <select id="energy-currency" v-model="energyCurrency" class="select">
                <option v-for="currency in CURRENCIES" :key="currency" :value="currency">{{ currency }}</option>
              </select>
            </div>
          </div>
        </div>
        <div class="row">
          <button class="btn btn--secondary btn--sm" type="button" :disabled="energyBusy || energyPriceValue === null" @click="saveEnergy">
            {{ energyBusy ? "Saving…" : "Save cost" }}
          </button>
          <span class="stat__sub" role="status" aria-live="polite">{{ energySaved ? "Saved." : "" }}</span>
        </div>
      </div>
    </section>

    <section class="card" aria-labelledby="settings-token-cost">
      <div class="card__head">
        <div>
          <h2 id="settings-token-cost">Token cost</h2>
          <p class="stat__sub">Per-million-token prices for the Overview cost preview.</p>
        </div>
      </div>
      <div class="card__body stack">
        <p v-if="tokenError" class="banner banner--warn" role="alert">{{ tokenError }}</p>
        <div class="cost-row">
          <div class="bs-field bs-field--mono">
            <label class="bs-field__label" for="token-input">Input</label>
            <div class="bs-field__box">
              <input id="token-input" v-model="tokenInputPrice" type="number" min="0" max="1000" step="0.001" inputmode="decimal" class="bs-field__input" />
            </div>
          </div>
          <div class="bs-field bs-field--mono">
            <label class="bs-field__label" for="token-cached">Cached</label>
            <div class="bs-field__box">
              <input id="token-cached" v-model="tokenCachedPrice" type="number" min="0" max="1000" step="0.001" inputmode="decimal" class="bs-field__input" />
            </div>
          </div>
          <div class="bs-field bs-field--mono">
            <label class="bs-field__label" for="token-output">Output</label>
            <div class="bs-field__box">
              <input id="token-output" v-model="tokenOutputPrice" type="number" min="0" max="1000" step="0.001" inputmode="decimal" class="bs-field__input" />
            </div>
          </div>
          <div class="bs-field bs-field--mono">
            <label class="bs-field__label" for="token-currency">Currency</label>
            <div class="bs-field__box">
              <select id="token-currency" v-model="tokenCurrency" class="select">
                <option v-for="currency in CURRENCIES" :key="currency" :value="currency">{{ currency }}</option>
              </select>
            </div>
          </div>
        </div>
        <div class="row">
          <button class="btn btn--secondary btn--sm" type="button" :disabled="tokenBusy || !tokenPricesValid" @click="saveTokenCost">
            {{ tokenBusy ? "Saving…" : "Save prices" }}
          </button>
          <span class="stat__sub" role="status" aria-live="polite">{{ tokenSaved ? "Saved." : "" }}</span>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
.cost-stack {
  display: grid;
  gap: var(--space-4);
}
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
.cost-row {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
  gap: var(--space-3) var(--space-4);
  align-items: end;
}
</style>
