<script setup lang="ts">
import { computed } from "vue";

/** IR-370: text that may be too long for its place. Short text wraps as
 *  usual; long text takes one line and a button opens it in full. `compact`
 *  is for rows of one fixed height: always one line, cut by its real width,
 *  and the text itself is the button. Its `limit` is what surely fits. */
const props = withDefaults(defineProps<{ text: string; limit?: number; compact?: boolean }>(), { limit: 110, compact: false });
const emit = defineEmits<{ show: [text: string] }>();
const long = computed(() => props.text.length > props.limit);
</script>

<template>
  <span v-if="!long" class="lt-short" :class="{ 'lt-short--compact': compact }">{{ text }}</span>
  <button v-else type="button" class="lt" :class="{ 'lt--compact': compact }" :title="compact ? text : undefined" @click="emit('show', text)">
    <span class="lt__text">{{ text.slice(0, 200) }}</span><span v-if="!compact" class="lt__more">show all</span>
  </button>
</template>

<style scoped>
.lt-short {
  overflow-wrap: anywhere;
}
.lt-short--compact {
  white-space: nowrap;
}
.lt {
  display: flex;
  width: 100%;
  min-width: 0;
  padding: 0;
  border: 0;
  background: none;
  font: inherit;
  color: inherit;
  text-align: left;
  cursor: pointer;
}
.lt__text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.lt--compact:hover .lt__text,
.lt--compact:focus-visible .lt__text {
  text-decoration: underline dotted;
  text-underline-offset: 3px;
}
.lt__more {
  flex: none;
  padding-left: 10px;
  color: var(--ink-3);
  text-decoration: underline;
  text-underline-offset: 3px;
}
</style>
