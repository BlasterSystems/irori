<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { live } from "../live";
import {
  armFleetPower,
  busyReason,
  canEnable,
  confirmFleetPower,
  enableWol,
  excludedText,
  fetchFleetPower,
  fetchPowerSchedule,
  hubTime,
  putPowerSchedule,
  SCHEDULE_STATUS_TEXT,
  type ScheduleView,
  outcomeLabel,
  wolReadiness,
  type FleetAction,
  type FleetArm,
  type FleetPowerNode,
  type FleetResult,
  type WolReadiness,
} from "../power";

/** IR-357: the top-bar Power panel (TransfersDock idiom) — Wake-on-LAN
 *  readiness per Spark, and fleet-wide shutdown / restart armed in two
 *  steps that list the exact nodes the hub will act on. */
const emit = defineEmits<{ close: [] }>();

const nodes = ref<FleetPowerNode[]>([]);
const loadError = ref<string | null>(null);

async function load(): Promise<void> {
  try {
    nodes.value = await fetchFleetPower();
    loadError.value = null;
  } catch (err) {
    loadError.value = err instanceof Error ? err.message : String(err);
  }
}
onMounted(() => {
  void load();
  void loadSchedule();
});

// ─── Daily schedule (IR-360, ADR-0030) ──────────────────────────────────────

const view = ref<ScheduleView | null>(null);
const draft = ref<{ enabled: boolean; shutdownAt: string; wakeAt: string; nodeIds: string[] } | null>(null);
const scheduleBusy = ref(false);
const scheduleError = ref<string | null>(null);
const scheduleSaved = ref(false);

function seedDraft(v: ScheduleView): void {
  draft.value = { enabled: v.schedule.enabled, shutdownAt: v.schedule.shutdownAt, wakeAt: v.schedule.wakeAt ?? "", nodeIds: [...v.schedule.nodeIds] };
}
async function loadSchedule(): Promise<void> {
  try {
    view.value = await fetchPowerSchedule();
    seedDraft(view.value);
  } catch (err) {
    scheduleError.value = err instanceof Error ? err.message : String(err);
  }
}
function toggleNode(id: string, on: boolean): void {
  if (draft.value === null) return;
  const set = new Set(draft.value.nodeIds);
  if (on) set.add(id);
  else set.delete(id);
  draft.value.nodeIds = [...set];
}
async function saveSchedule(): Promise<void> {
  const d = draft.value;
  if (d === null || scheduleBusy.value) return;
  scheduleBusy.value = true;
  scheduleError.value = null;
  scheduleSaved.value = false;
  try {
    view.value = await putPowerSchedule({ enabled: d.enabled, shutdownAt: d.shutdownAt, wakeAt: d.wakeAt === "" ? null : d.wakeAt, nodeIds: d.nodeIds });
    seedDraft(view.value);
    scheduleSaved.value = true;
  } catch (err) {
    scheduleError.value = err instanceof Error ? err.message : String(err);
  } finally {
    scheduleBusy.value = false;
  }
}
const lastRun = computed(() => {
  const st = view.value?.state;
  if (st === undefined || st.runDate === null) return [];
  return Object.entries(st.nodes).map(([id, n]) => ({ id, ...n }));
});
const schedulable = computed(() => nodes.value.filter((n) => n.excluded === null));

/** The live snapshot's reading wins over the panel's last fetch. */
function wolOf(n: FleetPowerNode): FleetPowerNode["wol"] {
  const snap = live.snapshots.get(n.id);
  return snap?.wol === undefined ? n.wol : snap.wol;
}
function readiness(n: FleetPowerNode): WolReadiness {
  return wolReadiness(wolOf(n));
}
const READINESS_TEXT: Record<WolReadiness, string> = {
  ready: "ready",
  off: "off",
  "not-persistent": "lost on reboot",
  unsupported: "not supported",
  unknown: "unknown",
};
function readinessChip(r: WolReadiness): string {
  return r === "ready" ? "chip--ok" : r === "unknown" ? "" : "chip--warn";
}
function portText(n: FleetPowerNode): string {
  const w = wolOf(n);
  return w === null ? (n.online ? "no readable RJ45 port" : "offline") : `${w.iface} · ${w.mac} · wake-on ${w.wakeOn || "—"}`;
}

const enabling = ref<Set<string>>(new Set());
const enableErrors = ref<Record<string, string>>({});
const fixable = computed(() => nodes.value.filter((n) => canEnable({ ...n, wol: wolOf(n) })));

async function enableOne(n: FleetPowerNode): Promise<void> {
  if (enabling.value.has(n.id)) return;
  enabling.value = new Set([...enabling.value, n.id]);
  const errors = { ...enableErrors.value };
  delete errors[n.id];
  enableErrors.value = errors;
  try {
    const wol = await enableWol(n.id);
    nodes.value = nodes.value.map((x) => (x.id === n.id ? { ...x, wol } : x));
  } catch (err) {
    enableErrors.value = { ...enableErrors.value, [n.id]: err instanceof Error ? err.message : String(err) };
  } finally {
    const next = new Set(enabling.value);
    next.delete(n.id);
    enabling.value = next;
  }
}
async function enableAll(): Promise<void> {
  for (const n of fixable.value) await enableOne(n);
}

// ─── Fleet actions (IR-356) ─────────────────────────────────────────────────

const armedAction = ref<FleetAction | null>(null);
const armed = ref<FleetArm | null>(null);
const actionBusy = ref(false);
const actionError = ref<string | null>(null);
const results = ref<{ action: FleetAction; rows: FleetResult[] } | null>(null);

async function arm(action: FleetAction): Promise<void> {
  actionError.value = null;
  results.value = null;
  actionBusy.value = true;
  try {
    armed.value = await armFleetPower(action);
    armedAction.value = action;
  } catch (err) {
    actionError.value = err instanceof Error ? err.message : String(err);
  } finally {
    actionBusy.value = false;
  }
}
function disarm(): void {
  if (!actionBusy.value) {
    armed.value = null;
    armedAction.value = null;
  }
}
async function confirm(): Promise<void> {
  const action = armedAction.value;
  const token = armed.value?.confirmToken;
  if (action === null || token === undefined) return;
  actionBusy.value = true;
  actionError.value = null;
  try {
    results.value = { action, rows: await confirmFleetPower(action, token) };
    armed.value = null;
    armedAction.value = null;
  } catch (err) {
    actionError.value = err instanceof Error ? err.message : String(err);
  } finally {
    actionBusy.value = false;
  }
}
function warningFor(n: FleetArm["nodes"][number], action: FleetAction): string | null {
  if (!n.online) return "offline — will be skipped";
  if (action === "reboot" && !n.canReboot) return "agent too old to restart — will be skipped";
  return busyReason(n.id, live.llmLive, live.jobs.values());
}
</script>

<template>
  <aside class="dock" role="dialog" aria-label="Power">
    <div class="dock-head">
      <h3>Power</h3>
      <button class="iconbtn" aria-label="Close power panel" @click="emit('close')">✕</button>
    </div>
    <div class="dock-body">
      <p v-if="loadError !== null" class="banner banner--warn" style="margin: 10px 14px">{{ loadError }}</p>

      <div class="xsub">
        <span class="label">Wake-on-LAN · RJ45</span>
      </div>
      <div v-for="n in nodes" :key="n.id" class="dockrow">
        <div class="dockrow-top">
          <span class="chip" :class="readinessChip(readiness(n))" style="flex: none">{{ READINESS_TEXT[readiness(n)] }}</span>
          <span class="xmodel">{{ n.name }}</span>
          <button
            v-if="canEnable({ ...n, wol: wolOf(n) })"
            class="btn btn--secondary btn--sm"
            :disabled="enabling.has(n.id)"
            :aria-label="`Enable Wake-on-LAN on ${n.name}`"
            @click="enableOne(n)"
          >{{ enabling.has(n.id) ? "working…" : "Enable" }}</button>
          <span
            v-else-if="n.online && !n.canSetWol && (readiness(n) === 'off' || readiness(n) === 'not-persistent')"
            class="stat__sub faint"
            title="This node's agent predates Wake-on-LAN control"
          >update agent</span>
        </div>
        <div class="dockrow-route">{{ portText(n) }}<template v-if="n.excluded !== null"> · {{ excludedText(n.excluded) }}</template></div>
        <p v-if="enableErrors[n.id]" class="stat__sub" style="margin: 4px 0 0; color: var(--thread-ink)">{{ enableErrors[n.id] }}</p>
      </div>
      <p v-if="nodes.length === 0 && loadError === null" class="dockrow dockrow-empty">no Sparks registered</p>
      <div v-if="fixable.length > 1" class="dockrow">
        <button class="btn btn--secondary btn--sm" :disabled="enabling.size > 0" @click="enableAll">Enable on all ({{ fixable.length }})</button>
      </div>
      <p class="stat__sub faint dockrow-note">
        A DGX Spark does not power on from a magic packet once it is fully off (IR-352). The daily schedule powers Sparks on
        with their own ACPI wake timer instead; Wake-on-LAN still helps hosts that honour it.
      </p>

      <div class="xsub"><span class="label">Fleet actions · Sparks</span></div>
      <div class="dockrow">
        <div class="row" style="gap: 8px">
          <button class="btn btn--secondary btn--sm" :disabled="actionBusy || armed !== null" @click="arm('shutdown')">Shut down all…</button>
          <button class="btn btn--secondary btn--sm" :disabled="actionBusy || armed !== null" @click="arm('reboot')">Restart all…</button>
        </div>
        <p v-if="actionError !== null" class="stat__sub" style="margin: 6px 0 0; color: var(--thread-ink)">{{ actionError }}</p>

        <div v-if="armed !== null && armedAction !== null" class="dconfirm" role="alertdialog" :aria-label="armedAction === 'shutdown' ? 'Confirm shut down all' : 'Confirm restart all'">
          <p class="stat__sub" style="margin: 0 0 6px">
            {{ armedAction === "shutdown" ? "Power off" : "Restart" }} these {{ armed.nodes.length }} Spark{{ armed.nodes.length === 1 ? "" : "s" }} in 10 s?
            Anything they serve stops.
          </p>
          <ul class="armlist">
            <li v-for="n in armed.nodes" :key="n.id">
              <span class="mono">{{ n.name }}</span>
              <span v-if="warningFor(n, armedAction) !== null" class="warn"> — {{ warningFor(n, armedAction) }}</span>
            </li>
            <li v-for="n in armed.excluded" :key="n.id" class="faint"><span class="mono">{{ n.name }}</span> — {{ excludedText(n.reason) }}</li>
          </ul>
          <div class="row" style="justify-content: flex-end; gap: 8px">
            <button class="btn btn--ghost btn--sm" :disabled="actionBusy" @click="disarm">Cancel</button>
            <button class="bs-link bs-link--thread" :disabled="actionBusy" @click="confirm">
              {{ actionBusy ? "working…" : armedAction === "shutdown" ? "Shut down" : "Restart" }}
            </button>
          </div>
        </div>

        <ul v-if="results !== null" class="armlist" aria-label="Fleet action results">
          <li v-for="r in results.rows" :key="r.id">
            <span class="mono">{{ r.name }}</span> — {{ outcomeLabel(r.status, results.action) }}<template v-if="r.error !== null && r.status === 'failed'">: {{ r.error }}</template>
          </li>
        </ul>
      </div>

      <div class="xsub"><span class="label">Daily schedule · Sparks</span></div>
      <div v-if="draft !== null && view !== null" class="dockrow">
        <label class="row" style="gap: 8px">
          <input v-model="draft.enabled" type="checkbox" />
          <span>Shut down every day, unless a node served a request in the last 10 min</span>
        </label>
        <div class="row sched-times">
          <span class="sched-pair">
            <label class="bs-field__label" for="schedShutdown">Shut down at</label>
            <input id="schedShutdown" v-model="draft.shutdownAt" type="time" class="bs-field__input sched-time" />
          </span>
          <span class="sched-pair">
            <label class="bs-field__label" for="schedWake">Power on at</label>
            <input id="schedWake" v-model="draft.wakeAt" type="time" class="bs-field__input sched-time" />
          </span>
        </div>
        <p class="stat__sub faint" style="margin: 2px 0 6px">
          Times in {{ view.timezone }} (Hub settings). Leave power-on empty to stay off. A busy node is retried every 5 min for 2 h.
        </p>
        <ul class="armlist" aria-label="Scheduled Sparks">
          <li v-for="n in schedulable" :key="n.id">
            <label class="row" style="gap: 6px">
              <input type="checkbox" :checked="draft.nodeIds.includes(n.id)" @change="toggleNode(n.id, ($event.target as HTMLInputElement).checked)" />
              <span class="mono">{{ n.name }}</span>
              <span v-if="draft.wakeAt !== '' && !n.canTimedWake" class="warn"> — no power-on: {{ n.online ? "no wake timer on this node or agent too old" : "offline" }}</span>
            </label>
          </li>
        </ul>
        <p v-if="scheduleError !== null" class="stat__sub" style="margin: 4px 0; color: var(--thread-ink)">{{ scheduleError }}</p>
        <div class="row" style="justify-content: space-between; gap: 8px">
          <span class="stat__sub faint">
            <template v-if="view.next !== null">next: off {{ hubTime(view.next.shutdownAt, view.timezone) }}<template v-if="view.next.wakeAt !== null"> · on {{ hubTime(view.next.wakeAt, view.timezone) }}</template></template>
            <template v-else>schedule off</template>
            <template v-if="scheduleSaved"> · saved</template>
          </span>
          <button class="btn btn--secondary btn--sm" :disabled="scheduleBusy" @click="saveSchedule">{{ scheduleBusy ? "working…" : "Save schedule" }}</button>
        </div>
        <template v-if="lastRun.length > 0">
          <div class="stat__sub" style="margin-top: 8px">Last run · {{ view.state.runDate }}</div>
          <ul class="armlist" aria-label="Last scheduled run">
            <li v-for="r in lastRun" :key="r.id">
              <span class="mono">{{ r.name }}</span> — {{ SCHEDULE_STATUS_TEXT[r.status] }}<template v-if="r.error !== null">: {{ r.error }}</template>
            </li>
          </ul>
        </template>
      </div>
      <p v-else-if="scheduleError !== null" class="banner banner--warn" style="margin: 10px 14px">{{ scheduleError }}</p>
    </div>
    <div class="dock-foot">
      <span class="stat__sub faint">actions are audited · 10 s grace</span>
      <button class="bs-link" @click="load(); loadSchedule()">Refresh</button>
    </div>
  </aside>
</template>

<style scoped>
/* Same chrome as TransfersDock (fixed right, z 8 per the layering contract). */
.dock {
  position: fixed;
  top: var(--topbar-h, 60px);
  right: 0;
  bottom: 0;
  z-index: 8;
  width: 400px;
  max-width: 100%;
  display: flex;
  flex-direction: column;
  background: var(--surface);
  border-left: 1px solid var(--rule-2);
  border-radius: var(--radius-panel) 0 0 var(--radius-panel);
}
.dock-head {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--rule);
}
.dock-head h3 {
  flex: 1;
  font-size: var(--fs-stat);
  font-weight: 600;
}
.dock-body {
  flex: 1;
  overflow: auto;
}
.dockrow {
  padding: 10px 14px;
  border-bottom: 1px solid var(--rule);
}
.dockrow-empty {
  color: var(--faint);
  font-family: var(--font-mono);
  font-size: 12px;
}
.dockrow-note {
  padding: 8px 14px;
  margin: 0;
}
.dockrow-top {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.dockrow-top .xmodel {
  flex: 1;
  min-width: 0;
  font-family: var(--font-mono);
  font-size: 12px;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dockrow-route {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--faint);
  margin-top: 2px;
}
.xsub {
  padding: 10px 14px 2px;
}
.xsub .label {
  display: block;
  margin-bottom: 6px;
}
.dconfirm {
  margin-top: 8px;
  border: 1px solid var(--thread);
  background: var(--thread-wash);
  border-radius: var(--radius-control);
  padding: 8px 10px;
}
.armlist {
  list-style: none;
  margin: 6px 0 8px;
  padding: 0;
  font-size: 12px;
}
.sched-times {
  gap: 8px;
  align-items: center;
  margin-top: 8px;
  flex-wrap: wrap;
}
.sched-pair {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  white-space: nowrap;
}
.sched-time {
  /* Room for a 12-hour locale's AM/PM segment (the value is always 24 h). */
  width: auto;
  min-width: 8.5rem;
  font-family: var(--font-mono);
}
.armlist .mono {
  font-family: var(--font-mono);
}
.armlist .warn {
  color: var(--thread-ink);
}
.dock-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  border-top: 1px solid var(--rule);
  padding: 8px 14px;
}
@media (max-width: 720px) {
  .dock {
    width: 100%;
    border-left: 0;
    border-radius: 0;
  }
}
</style>
