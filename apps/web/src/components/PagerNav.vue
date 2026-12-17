<script setup lang="ts">
import type { PageView } from "../serve";

/** IR-370: previous/next over one page of a list; a single page shows only
 *  its count. */
defineProps<{ view: PageView<unknown>; label: string }>();
const emit = defineEmits<{ go: [page: number] }>();
</script>

<template>
  <span v-if="view.total > 0" class="pager">
    <template v-if="view.pages > 1">
      <span aria-live="polite">{{ view.from }}–{{ view.to }} of {{ view.total }}</span>
      <button type="button" :aria-label="`Previous ${label}`" :disabled="view.page === 0" @click="emit('go', view.page - 1)">‹</button>
      <button type="button" :aria-label="`Next ${label}`" :disabled="view.page >= view.pages - 1" @click="emit('go', view.page + 1)">›</button>
    </template>
    <span v-else>{{ view.total }}</span>
  </span>
</template>

<style scoped>
.pager {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font: 400 var(--fs-data-sm) / 1 var(--font-mono);
  color: var(--ink-3);
  white-space: nowrap;
}
.pager button {
  width: 32px;
  height: 28px;
  margin-left: 4px;
  border: 1px solid var(--rule-2);
  border-radius: var(--radius-control);
  background: none;
  cursor: pointer;
}
.pager button:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
@media (max-width: 900px) {
  .pager button {
    width: 44px;
    height: 44px;
  }
}
</style>
