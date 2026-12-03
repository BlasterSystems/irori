<template>
  <span
    class="tip"
    :class="{ 'tip--end': align === 'end' }"
    :data-tip="text"
    tabindex="0"
    :aria-describedby="tipId"
  >
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 11v5" /><path d="M12 8h.01" /></svg>
    <span :id="tipId" class="visually-hidden">{{ text }}</span>
  </span>
</template>

<script setup lang="ts">
import { useId } from "vue";
/**
 * Tooltip metadata affordance (IRI-025): visible = primary value, hover/focus
 * = detail. IR-347: the trigger is keyboard-focusable and its copy is exposed
 * to assistive tech through a visually hidden node (`aria-describedby`), so a
 * screen reader announces the detail, not just a generic trigger name.
 * `align="end"` opens the box leftwards so a right-column tooltip never
 * overflows a phone viewport.
 */
withDefaults(defineProps<{ text: string; align?: "start" | "end" }>(), { align: "start" });
const tipId = useId();
</script>
