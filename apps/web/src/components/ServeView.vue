<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { fetchCleanup, fetchNodes, fetchNodeLlm, fetchRecipeDraft, type LlmSnapshot } from "../api";
import { auditDomainHash } from "../audit-data";
import { logsSetupHash } from "../logs-data";
import { vScrimClose } from "../scrim";
import { vDialog } from "../dialog";
import { live } from "../live";
import { fetchAllModelsNamed, fetchPlacement, placementChip } from "../models";
import { MAX_SETUP_NODES, type NodeInfo, type PlacementRow, type SetupTransfer, type TransferStage } from "@irori/core";
import {
  applySetupStates,
  cancelTransfer,
  createSetup,
  createTransfer,
  deleteSetup,
  engineLogEmptyText,
  fetchSetups,
  fetchSetup,
  openSetupLog,
  patchSetup,
  runningEnginesFromProbes,
  sanitizeWorkerIds,
  ownsProbePort,
  probeableNodeIds,
  probeSeesEngine,
  portClashMessage,
  scriptPathError,
  setupChipView,
  setupNodeLines,
  setupSubline,
  setupSummaryLine,
  sortSetupsForBoard,
  stagePercent,
  stageVal,
  startSetup,
  stopSetup,
  adoptSetup,
  externalEngineFor,
  validateScripts,
  workerCapHint,
  composeScriptPath,
  splitRecipePaths,
  parseCommand,
  formatCommand,
  apiKeyError,
  apiKeyPayload,
  apiKeyReviewText,
  type RunningEngineRow,
  type SetupCreateInput,
  type SetupInfo,
  type SetupLogLine,
} from "../serve";

/* ── Fleet + setups state ─────────────────────────────────────────────────── */

const nodes = ref<NodeInfo[]>([]);
const setups = ref<SetupInfo[]>([]);
const loading = ref(true);
const error = ref<string | null>(null);
/** Latest LLM probe per node id — ALL nodes, not just setup heads (IR-152:
 *  the Running-now section must see engines no setup manages). */
const probes = ref<Map<string, LlmSnapshot | null>>(new Map());
let pollTimer: ReturnType<typeof setInterval> | undefined;
let loadSeq = 0;

async function load(): Promise<void> {
  const seq = ++loadSeq;
  try {
    const rows = await fetchSetups();
    if (seq !== loadSeq) return;
    setups.value = rows;
    error.value = null;
  } catch (err) {
    if (seq !== loadSeq) return;
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    if (seq === loadSeq) loading.value = false;
  }
}

/** IR-152: setup-state SSE frames (via the app-wide live store) overlay the
 *  REST rows so chips flip instantly; the 2.5 s poll stays the convergent
 *  source of truth (applySetupStates refuses stale frames). */
const board = computed<SetupInfo[]>(() => {
  const states = live.events.value.filter((e) => e.type === "setup-state");
  const merged = applySetupStates(setups.value, states);
  return sortSetupsForBoard(merged);
});

const summaryLine = computed(() => (setups.value.length === 0 ? "" : setupSummaryLine(setups.value)));

/**
 * IR-155: the "is this row's engine answering" truth for chips and node lines —
 * only for the row that OWNS the port. A sibling that never started (or lost the
 * port to a later start) must not read "serving :PORT" off someone else's engine.
 */
function probeSees(setup: SetupInfo): boolean {
  if (!probeSeesEngine(setup, probes.value)) return false;
  // IRI-187: the engine's model decides which row owns it — after IRI-191's
  // provenance (who launched it), when the node's agent reports it.
  const port = probes.value.get(setup.headNodeId)?.ports.find((p) => p.port === setup.port);
  return ownsProbePort(setup, setups.value, port?.model ?? null, { origin: port?.origin, originSetupId: port?.originSetupId ?? null });
}

/**
 * Stop stays available whenever an engine answers this row's port and this row
 * has actually run one before: with two pre-guard live rows on one port the
 * ownership rule is a heuristic (last start wins), and hiding the only control
 * that kills a live engine would strand it.
 */
function canStop(setup: SetupInfo): boolean {
  return setup.lastStartedAt !== null && probeSeesEngine(setup, probes.value);
}

function chipView(setup: SetupInfo) {
  return setupChipView(setup, { probeSees: probeSees(setup) });
}

/**
 * IR-221 skin mapping over setupChipView (helper logic untouched): healthy is
 * the resting state — the card/drawer carry no state chrome for it (IR-103
 * rule, as on Overview) — and idle rows read as stage chips, not muted ones.
 */
function stateChip(setup: SetupInfo): { label: string; cls: string; dot: string } {
  const view = chipView(setup);
  if (view.label === "healthy") return { label: "", cls: "", dot: "" };
  return { ...view, cls: view.cls === "chip--muted" ? "chip--stage" : view.cls };
}

async function refreshLlm(nodeIds: string[]): Promise<void> {
  for (const nodeId of nodeIds) {
    try {
      probes.value.set(nodeId, await fetchNodeLlm(nodeId));
    } catch {
      // Keep the last good snapshot; retried on the next poll. Seeding once
      // froze tok/s at page-load values and cached "no probe" forever after
      // a single failed fetch.
    }
  }
}

/** IR-152: every detected engine, managed or not — probe truth only. */
const runningNow = computed<RunningEngineRow[]>(() =>
  runningEnginesFromProbes(
    [...probes.value].flatMap(([nodeId, snap]) => (snap === null ? [] : [{ nodeId, ports: snap.ports }])),
    nodes.value,
    setups.value,
  ),
);

function decodeTps(setup: SetupInfo): number | null {
  const snap = probes.value.get(setup.headNodeId) ?? null;
  if (snap === null) return null;
  const port = snap.ports.find((p) => p.port === setup.port);
  return port?.decodeTps ?? null;
}

/** IR-192: only nodes that can answer a probe (no NAS, no offline agent). */
function probeNodeIds(): string[] {
  return probeableNodeIds(nodes.value, setups.value);
}

const props = defineProps<{ route?: { recipeJob?: string | null } }>();

onMounted(async () => {
  try {
    nodes.value = await fetchNodes();
  } catch {
    /* registry unavailable — cards still render */
  }
  // IRI-082: "#/serve?recipeJob=<id>" deep-links a settled recipe install —
  // fetch the draft and open the wizard pre-filled (operator confirms).
  if (props.route?.recipeJob) {
    void fetchRecipeDraft(props.route.recipeJob)
      .then((draft) => {
        openWizard();
        const w = wizard.value;
        w.name = draft.name;
        w.kind = draft.kind;
        w.headNodeId = draft.headNodeId;
        w.workerIds = draft.workerNodeIds;
        w.model = draft.name;
        w.recipeFolder = "/opt/irori/recipes";
        w.startName = "start.sh";
        w.stopName = "stop.sh";
        w.envModelName = true;
        w.envPort = true;
        wizardPort.value = draft.port;
        draftNotice.value = `Recipe draft ${draft.name} staged — confirm the node/worker choice, then create (nothing auto-starts).`;
      })
      .catch(() => {});
  }
  await load();
  await refreshLlm(probeNodeIds());
  pollTimer = setInterval(() => {
    void load();
    void fetchNodes()
      .then((rows) => {
        nodes.value = rows;
      })
      .catch(() => {});
    void refreshLlm(probeNodeIds());
    if (selected.value !== null) void refreshDetail();
    if (wizardOpen.value && activeTransfer.value !== null && created.value !== null) void refreshWizardTransfer();
  }, 2500);
});

onBeforeUnmount(() => {
  clearInterval(pollTimer);
  closeLog();
});

/* ── Card actions ─────────────────────────────────────────────────────────── */

const actionError = ref<string | null>(null);
/** IR-152: per-action in-flight refs — the button disables and reads
 *  "Starting…" until the call returns (double-submit guard + feedback that
 *  used to wait for the next 2.5 s poll). */
const startingId = ref<string | null>(null);
const stoppingId = ref<string | null>(null);
const removingId = ref<string | null>(null);

async function onStart(setup: SetupInfo): Promise<void> {
  if (startingId.value !== null) return;
  startingId.value = setup.id;
  actionError.value = null;
  try {
    await startSetup(setup.id);
    await load();
  } catch (err) {
    actionError.value = err instanceof Error ? err.message : String(err);
  } finally {
    startingId.value = null;
  }
}

/**
 * IRI-191: Adopt an engine started outside Irori into an existing setup. Armed
 * like Stop: the confirm click says what adoption means — the setup's bearer
 * token is then sent to that engine, and Stop runs the setup's stop script.
 */
const armedAdopt = ref<string | null>(null);
const adoptingId = ref<string | null>(null);
let armedAdoptTimer: ReturnType<typeof setTimeout> | undefined;

async function onArmAdopt(setupId: string): Promise<void> {
  if (armedAdopt.value !== setupId) {
    armedAdopt.value = setupId;
    clearTimeout(armedAdoptTimer);
    armedAdoptTimer = setTimeout(() => (armedAdopt.value = null), 6000);
    return;
  }
  armedAdopt.value = null;
  if (adoptingId.value !== null) return;
  adoptingId.value = setupId;
  actionError.value = null;
  try {
    await adoptSetup(setupId);
    await load();
  } catch (err) {
    actionError.value = err instanceof Error ? err.message : String(err);
  } finally {
    adoptingId.value = null;
  }
}

function externalEngine(setup: SetupInfo): { model: string } | null {
  return externalEngineFor(setup, probes.value);
}

/** Armed stop: first click arms, second within 4 s confirms. */
const armedStop = ref<string | null>(null);
let armedTimer: ReturnType<typeof setTimeout> | undefined;

function onArmStop(setup: SetupInfo): void {
  if (armedStop.value !== setup.id) {
    armedStop.value = setup.id;
    clearTimeout(armedTimer);
    armedTimer = setTimeout(() => {
      armedStop.value = null;
    }, 4000);
    return;
  }
  clearTimeout(armedTimer);
  armedStop.value = null;
  void onStop(setup);
}

async function onStop(setup: SetupInfo): Promise<void> {
  if (stoppingId.value !== null) return;
  stoppingId.value = setup.id;
  actionError.value = null;
  try {
    await stopSetup(setup.id);
    await load();
  } catch (err) {
    actionError.value = err instanceof Error ? err.message : String(err);
  } finally {
    stoppingId.value = null;
  }
}

/**
 * IR-152: Adopt — an unmanaged engine the probe sees becomes manageable:
 * the wizard opens prefilled with the detected model/port/head so the owner
 * supplies the real script pair. No row is created here: a setup with
 * placeholder scripts would fail `test -x` at every start (the exact
 * dead-on-arrival trap this ticket removes), and the wizard's Create is the
 * honest path.
 */
function onAdopt(row: RunningEngineRow): void {
  openWizard();
  wizard.value.name = row.model ?? `${row.backend}:${row.port}`;
  wizard.value.model = row.model ?? "";
  wizard.value.kind = "single";
  wizard.value.headNodeId = row.nodeId;
  wizard.value.workerIds = [];
  wizardPort.value = row.port;
  // Type is answered; Model is only answered when the probe REPORTED one —
  // an engine that answers without a model id would otherwise reach Review
  // with an empty model and fail the server contract on Create.
  step.value = row.model === null ? 2 : 3;
  maxVisited.value = step.value;
  actionError.value = null;
}

/** Running-now managed row: jump straight to that setup's drawer. */
function openManaged(row: RunningEngineRow): void {
  const s = setups.value.find((x) => x.id === row.managedSetupId);
  if (s !== undefined) void openDetail(s);
}

/** IRI-078: the Logs button opens the durable view pre-filtered to that
 *  setup and its latest run (acceptance: jump-to-context from Serve). */
function openDurableLogs(setup: SetupInfo): void {
  location.hash = logsSetupHash(setup.id, setup.lastRunId);
}

/* ── Detail drawer ────────────────────────────────────────────────────────── */

const selected = ref<SetupInfo | null>(null);
const detail = ref<{ setup: SetupInfo; transfers: SetupTransfer[] } | null>(null);
const detailError = ref<string | null>(null);
const logLines = ref<SetupLogLine[]>([]);
let closeLogFn: (() => void) | null = null;
let detailId: string | null = null;

function closeLog(): void {
  closeLogFn?.();
  closeLogFn = null;
}

async function openDetail(setup: SetupInfo): Promise<void> {
  selected.value = setup;
  detailError.value = null;
  logLines.value = [];
  detailId = setup.id;
  closeLog();
  closeLogFn = openSetupLog(
    setup.id,
    (line) => {
      logLines.value.push(line);
      if (logLines.value.length > 500) logLines.value.splice(0, logLines.value.length - 500);
    },
    () => {},
  );
  await refreshDetail();
}

async function refreshDetail(): Promise<void> {
  if (selected.value === null) return;
  const id = selected.value.id;
  try {
    const d = await fetchSetup(id);
    if (detailId !== d.setup.id) return;
    detail.value = d;
    selected.value = d.setup;
    detailError.value = null; // success clears a stale banner
  } catch (err) {
    if (detailId !== id) return; // the failing request no longer owns the drawer
    detailError.value = err instanceof Error ? err.message : String(err);
  }
}

function closeDetail(): void {
  selected.value = null;
  detail.value = null;
  detailId = null;
  closeLog();
}

const latestStages = computed<TransferStage[]>(() => {
  const transfers = detail.value?.transfers ?? [];
  if (transfers.length === 0) return [];
  return transfers[0]!.stages;
});

function fmtTime(ts: number): string {
  return new Date(ts).toLocaleTimeString();
}

/** Duplicate: opens the wizard prefilled with a fresh name. */
function onDuplicate(setup: SetupInfo): void {
  openWizard(setup);
  wizard.value.name = `${setup.name} (copy)`;
  wizard.value.editId = null;
  // IRI-185: a stored token is write-only, so a copy starts without one.
  wizard.value.apiKeyStored = false;
  wizard.value.apiKeyNotCopied = setup.apiKeySet === true;
}

async function onRemove(setup: SetupInfo): Promise<void> {
  if (armedStop.value !== `rm-${setup.id}`) {
    armedStop.value = `rm-${setup.id}`;
    clearTimeout(armedTimer);
    armedTimer = setTimeout(() => {
      armedStop.value = null;
    }, 4000);
    return;
  }
  if (removingId.value !== null) return;
  clearTimeout(armedTimer);
  armedStop.value = null;
  removingId.value = setup.id;
  try {
    await deleteSetup(setup.id);
    closeDetail();
    await load();
  } catch (err) {
    actionError.value = err instanceof Error ? err.message : String(err);
  } finally {
    removingId.value = null;
  }
}

/* ── Wizard ───────────────────────────────────────────────────────────────── */

const wizardOpen = ref(false);
const step = ref(1);
const busy = ref(false);
const wizardError = ref<string | null>(null);
/** IR-152: furthest step reached — step dots navigate back to visited steps
 *  instead of only Next moving forward. */
const maxVisited = ref(1);

interface WizardState {
  editId: string | null;
  name: string;
  kind: "single" | "cluster";
  headNodeId: string;
  workerIds: string[];
  model: string;
  /** IRI-051: scripts are entered as a recipe folder plus start/stop names;
   *  the stored full paths are composed on submit (composeScriptPath).
   *  IRI-184: each name field holds a command — the script, then optional
   *  arguments (`service.sh start`), split by parseCommand. */
  recipeFolder: string;
  startName: string;
  stopName: string;
  envModelName: boolean;
  envPort: boolean;
  envExtraArgs: boolean;
  extraArgs: string;
  envModelPath: boolean;
  /** M8: route traffic through the agent capture proxy (ADR-0008). */
  capture: boolean;
  /** IR-52: store deduped request/response bodies (needs capture). */
  retain: boolean;
  /** IRI-185: bearer token typed now (never prefilled — the browser does not
   *  receive a stored one), whether the edited setup holds one, the "remove
   *  it" tick, and whether a duplicate's source had one that was not copied. */
  apiKey: string;
  apiKeyStored: boolean;
  apiKeyClear: boolean;
  apiKeyNotCopied: boolean;
}

const wizard = ref<WizardState>({
  editId: null,
  name: "",
  kind: "single",
  headNodeId: "",
  workerIds: [],
  model: "",
  recipeFolder: "",
  startName: "",
  stopName: "",
  envModelName: false,
  envPort: true,
  envExtraArgs: false,
  extraArgs: "",
  envModelPath: true,
  capture: false,
  retain: false,
  apiKey: "",
  apiKeyStored: false,
  apiKeyClear: false,
  apiKeyNotCopied: false,
});

/** IRI-184: each command field split into its script and arguments. */
const startCommand = computed(() => parseCommand(wizard.value.startName));
const stopCommand = computed(() => parseCommand(wizard.value.stopName));
/** IRI-051: the stored full paths, composed from the recipe folder + names. */
const composedStart = computed(() => composeScriptPath(wizard.value.recipeFolder, startCommand.value.script));
const composedStop = computed(() => composeScriptPath(wizard.value.recipeFolder, stopCommand.value.script));

/** IRI-051: id → name for the review step; a short-id fallback keeps the row
 *  readable when the registry is unavailable or an id is stale. */
function nodeName(id: string): string {
  if (id === "") return "—";
  return nodes.value.find((n) => n.id === id)?.name ?? `${id.slice(0, 8)}…`;
}

/** IRI-051: the env story as value-bearing chips — the exported vars WITH
 *  their values, plus the capture/bodies toggles, instead of one flag-name wall. */
const envChips = computed(() => {
  const w = wizard.value;
  const chips: string[] = [];
  if (w.envModelName) chips.push("MODEL_NAME");
  if (w.envPort || w.capture) chips.push("PORT");
  if (w.envModelPath) chips.push("MODEL_PATH");
  if (w.envExtraArgs && w.extraArgs.trim() !== "") chips.push(`EXTRA_ARGS=${w.extraArgs.trim()}`);
  if (w.capture) chips.push("capture on");
  if (w.capture && w.retain) chips.push("bodies kept");
  return chips;
});

/**
 * Sanitize worker ids against the loaded node inventory (IRI-041). An empty
 * inventory (registry unavailable) must not wipe workers — pass through and
 * let the server validate with a precise error instead.
 */
function cleanWorkerIds(workerIds: string[], headNodeId: string): string[] {
  return nodes.value.length > 0 ? sanitizeWorkerIds(workerIds, headNodeId, nodes.value) : workerIds;
}

function openWizard(from?: SetupInfo): void {
  wizardOpen.value = true;
  step.value = 1;
  maxVisited.value = 1;
  wizardError.value = null;
  validation.value = null;
  validatedKey = null;
  placementRows.value = null;
  created.value = null;
  createdInput.value = null;
  activeTransfer.value = null;
  const w = wizard.value;
  w.editId = from?.id ?? null;
  w.name = from?.name ?? "";
  w.kind = from?.kind ?? "single";
  w.headNodeId = from?.headNodeId ?? firstHeadId();
  w.workerIds = from ? cleanWorkerIds(from.nodes.map((n) => n.nodeId), w.headNodeId) : [];
  w.model = from?.model ?? "";
  // IRI-051: the port must follow the source setup on edit/duplicate — this
  // ref was never assigned in openWizard, so edits submitted 8080 (or a value
  // stale from a previous wizard session).
  wizardPort.value = from?.port ?? 8080;
  // IRI-051: split stored paths into folder + names; differing dirnames fall
  // back to full paths in the name fields (compose passes them verbatim).
  const split = splitRecipePaths(from?.scriptStart ?? "", from?.scriptStop ?? "");
  w.recipeFolder = split.folder;
  // IRI-184: the fields are commands, so stored arguments are re-joined (and
  // a path with a space is quoted so it parses back to one word).
  w.apiKey = "";
  w.apiKeyStored = from?.apiKeySet === true;
  w.apiKeyClear = false;
  w.apiKeyNotCopied = false;
  w.startName = formatCommand(split.startName, from?.scriptStartArgs ?? []);
  w.stopName = formatCommand(split.stopName, from?.scriptStopArgs ?? []);
  if (from) {
    w.envModelName = from.env.modelName;
    w.envPort = from.env.port;
    w.envExtraArgs = from.env.extraArgs.length > 0;
    w.extraArgs = from.env.extraArgs;
    w.envModelPath = from.env.modelPath;
    w.capture = from.captureProxy === true;
    w.retain = from.bodyRetention === true;
  } else {
    w.envModelName = false;
    w.envPort = true;
    w.envExtraArgs = false;
    w.extraArgs = "";
    w.envModelPath = true;
    w.capture = false;
    w.retain = false;
  }
  loadModelChoices("");
}

function firstHeadId(): string {
  const preferred = nodes.value.find((n) => n.online && n.role === "head") ?? nodes.value.find((n) => n.online);
  return preferred?.id ?? nodes.value[0]?.id ?? "";
}

/** ADR-0008 §7: capture setups pre-fill EXTRA_ARGS with a loopback-bind hint. */
function onCaptureToggle(): void {
  if (!wizard.value.capture) wizard.value.retain = false;
  if (wizard.value.capture && !wizard.value.envExtraArgs && wizard.value.extraArgs.trim().length === 0) {
    wizard.value.envExtraArgs = true;
    wizard.value.extraArgs = "--host 127.0.0.1";
  }
}

function closeWizard(): void {
  wizardOpen.value = false;
}
// IRI-185: a typed token does not outlive the wizard, however it closes.
watch(wizardOpen, (open) => {
  if (!open) wizard.value.apiKey = "";
});

const STEPS = ["Type", "Model", "Scripts", "Placement", "Review"];

/** IR-152: field-level messages for typed-but-invalid paths (the error
 *  banner alone left the owner guessing which box was wrong). Empty paths are
 *  "required" errors surfaced by Next, not inline noise on untouched fields. */
const startPathError = computed(
  () => startCommand.value.error ?? (composedStart.value === "" ? null : scriptPathError(composedStart.value)),
);
const stopPathError = computed(
  () => stopCommand.value.error ?? (composedStop.value === "" ? null : scriptPathError(composedStop.value)),
);
/** A non-empty folder must itself be absolute; when the folder is empty the
 *  name fields carry full paths and compose passes them verbatim. */
const folderPathError = computed(() => (wizard.value.recipeFolder.trim() === "" ? null : scriptPathError(wizard.value.recipeFolder.trim())));
/** IRI-185: the bearer-token field's message, and its review-step wording. */
const apiKeyDraft = computed(() => ({ typed: wizard.value.apiKey, stored: wizard.value.apiKeyStored, clear: wizard.value.apiKeyClear }));
const apiKeyFieldError = computed(() => apiKeyError(wizard.value.apiKey));
const workerHint = computed(() => workerCapHint(wizard.value.workerIds.length, wizard.value.kind));
const workerCap = MAX_SETUP_NODES - 1;

function gotoStep(n: number): void {
  if (n < 1 || n > maxVisited.value || n === step.value) return;
  wizardError.value = null;
  step.value = n;
  if (n === 2) void loadModelChoices(modelSearch.value);
  if (n === 4) void loadPlacement();
}

/** Step 3 gate: rules first, then an automatic head-side `test -x` (IR-152:
 *  validation was opt-in and owners burned starts on DOA paths — the check
 *  now happens before the row is ever saved). A failed head fetch never
 *  blocks: the server re-checks at save/start with a precise error. */
async function nextStep(): Promise<void> {
  wizardError.value = null;
  if (step.value === 1 && wizard.value.headNodeId === "") {
    wizardError.value = "pick a head node";
    return;
  }
  if (step.value === 2 && wizard.value.model === "") {
    wizardError.value = "pick a model";
    return;
  }
  if (step.value === 3) {
    // Command errors first: an unclosed quote can leave the script empty, and
    // "required" would then name the wrong problem.
    if (startPathError.value !== null || stopPathError.value !== null) {
      wizardError.value = startPathError.value ?? stopPathError.value;
      return;
    }
    if (composedStart.value === "" || composedStop.value === "") {
      wizardError.value = "both a start and a stop command are required";
      return;
    }
    if (apiKeyFieldError.value !== null) {
      wizardError.value = apiKeyFieldError.value;
      return;
    }
    // Re-validate whenever the head or either path changed since the last
    // check — a cached ok for a different script set is exactly the
    // dead-on-arrival trap this gate exists for.
    if ((validation.value === null || validatedKey !== scriptsKey()) && !validating.value) {
      validating.value = true;
      try {
        const key = scriptsKey();
        validation.value = await validateScripts(wizard.value.headNodeId, [composedStart.value, composedStop.value]);
        validatedKey = key;
      } catch {
        validation.value = null; // head unreachable — don't block, save/start re-check
        validatedKey = null;
      } finally {
        validating.value = false;
      }
      const bad = (validation.value ?? []).filter((v) => !v.ok);
      if (bad.length > 0) {
        wizardError.value = bad.map((v) => `${v.error} — ${v.script}`).join(" · ");
        return;
      }
    }
  }
  if (step.value < 5) {
    step.value += 1;
    maxVisited.value = Math.max(maxVisited.value, step.value);
    if (step.value === 2) void loadModelChoices("");
    if (step.value === 4) void loadPlacement();
  }
}

function prevStep(): void {
  wizardError.value = null;
  if (step.value > 1) step.value -= 1;
}

/* Step 2 — model search over the NAS catalog (chained HF handled in step 4). */

const modelChoices = ref<Array<{ name: string; runtime: string; repository: string; bytes: number }>>([]);
const modelSearch = ref("");

async function loadModelChoices(q: string): Promise<void> {
  try {
    // IRI-051: the whole catalog, name-ordered client-side — a single server
    // page (25) is collation-selected and truncates families.
    const all = await fetchAllModelsNamed(q);
    modelChoices.value = all.map((m) => ({ name: m.name, runtime: m.runtime, repository: m.repository, bytes: m.bytes }));
  } catch {
    modelChoices.value = [];
  }
}

let searchTimer: ReturnType<typeof setTimeout> | undefined;
function onModelSearch(): void {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => void loadModelChoices(modelSearch.value), 300);
}

function onPickModel(name: string): void {
  wizard.value.model = name;
  placementRows.value = null;
}

/* Step 3 — create-time script validation via the head agent (test -x). */

const validation = ref<Array<{ script: string; ok: boolean; error: string | null }> | null>(null);
const validating = ref(false);
/** IR-152 fix (review): the cache is keyed by the exact (head, start, stop)
 *  triple it validated. Without the key, validate → Back → edit to a
 *  nonexistent absolute path → Next skipped the re-check and saved the DOA
 *  row the ticket exists to prevent. */
let validatedKey: string | null = null;

function scriptsKey(): string {
  return JSON.stringify([wizard.value.headNodeId, composedStart.value, composedStop.value]);
}

async function onValidate(): Promise<void> {
  validating.value = true;
  validation.value = null;
  validatedKey = null;
  wizardError.value = null;
  try {
    const key = scriptsKey();
    validation.value = await validateScripts(wizard.value.headNodeId, [composedStart.value, composedStop.value]);
    validatedKey = key;
  } catch (err) {
    wizardError.value = err instanceof Error ? err.message : String(err);
  } finally {
    validating.value = false;
  }
}

/* Step 4 — placement: per-node plan + staged transfers on the created setup. */

const placementRows = ref<null | PlacementRow[]>(null);

// Placement tie-in (SPEC §11.6): a failed capacity check offers
// "Clean up disk — est. +N GB" from the node's latest audit.
const CAPACITY_RE = /needs \d+ bytes, only \d+ free/;
const capacityRows = computed(() => (placementRows.value ?? []).filter((p) => p.action === "unavailable" && p.reason !== null && CAPACITY_RE.test(p.reason)));
const hygieneOffers = ref<Map<string, number>>(new Map());
const hygieneNode = ref<{ id: string; name: string } | null>(null);
/** IR-240: refetch per capacityRows change (no once-per-node guard) and on
 *  drawer close — a hygiene-clean never writes an audit row, so the stale
 *  map must be re-pulled after the fresh audit the drawer now follows with. */
async function refreshHygieneOffers(): Promise<void> {
  for (const row of capacityRows.value) {
    void fetchCleanup(row.node.id)
      .then((state) => {
        const report = state.latestAudit?.report;
        const categories = report !== null && report !== undefined && Array.isArray((report as { categories?: unknown }).categories)
          ? (report as { categories: Array<{ reclaimableBytes: number }> }).categories
          : [];
        hygieneOffers.value.set(row.node.id, categories.reduce((sum, c) => sum + c.reclaimableBytes, 0));
      })
      .catch(() => hygieneOffers.value.set(row.node.id, 0));
  }
}
watch(capacityRows, () => {
  void refreshHygieneOffers();
});
function closeHygiene(): void {
  hygieneNode.value = null;
  void refreshHygieneOffers();
}
function openHygiene(nodeId: string, name: string): void {
  hygieneNode.value = { id: nodeId, name };
}
const created = ref<SetupInfo | null>(null);
/** Payload snapshot captured when `created` was persisted — detects form edits
 *  after a saved-but-unstarted row so retries replace instead of fork (IR-76). */
const createdInput = ref<string | null>(null);
const activeTransfer = ref<SetupTransfer | null>(null);

function targetIds(): string[] {
  return wizard.value.kind === "cluster" ? [wizard.value.headNodeId, ...wizard.value.workerIds] : [wizard.value.headNodeId];
}

/** The setup payload from the wizard's current state. Throws on a command
 *  that did not parse (IRI-184 review): the step chips can return to Review
 *  past an edited Scripts step, and a half-quoted command still yields a
 *  schema-valid argument list the server could not tell from an intended one.
 *  Every save path builds its payload here, inside its own try/catch. */
function wizardInput(): SetupCreateInput {
  const w = wizard.value;
  const commandError = startCommand.value.error ?? stopCommand.value.error;
  if (commandError !== null) throw new Error(`fix the ${startCommand.value.error !== null ? "start" : "stop"} command on the Scripts step: ${commandError}`);
  return {
    name: w.name.trim() || w.model,
    kind: w.kind,
    model: w.model,
    port: wizardPort.value,
    headNodeId: w.headNodeId,
    nodes: w.kind === "cluster" ? cleanWorkerIds(w.workerIds, w.headNodeId).map((nodeId) => ({ nodeId, role: "worker" as const })) : [],
    scriptStart: composedStart.value,
    scriptStop: composedStop.value,
    scriptStartArgs: startCommand.value.args,
    scriptStopArgs: stopCommand.value.args,
    env: {
      modelName: w.envModelName,
      port: w.envPort,
      extraArgs: w.envExtraArgs ? w.extraArgs : "",
      modelPath: w.envModelPath,
    },
    captureProxy: w.capture,
    bodyRetention: w.retain,
    ...apiKeyPayload(apiKeyDraft.value),
  };
}

async function ensureCreated(): Promise<SetupInfo> {
  if (created.value !== null) return created.value;
  if (wizard.value.editId !== null) {
    // Edit: transfers run against the EXISTING setup — patch it with the
    // wizard's values first so the plan matches what will be saved.
    // IRI-185 (review): never the token here. This patch happens before the
    // operator confirms on Review, and a removed token cannot be read back —
    // the token changes only with the final Save.
    const { apiKey: _held, ...withoutToken } = wizardInput();
    void _held;
    const patched = await patchSetup(wizard.value.editId, withoutToken);
    created.value = patched;
    return patched;
  }
  const setup = await createSetup(wizardInput());
  createdInput.value = JSON.stringify(wizardInput());
  created.value = setup;
  return setup;
}

/** Create-or-reuse for launch/save (IR-76): a row persisted by an earlier
 *  attempt (failed start, staged transfer) is replaced when the wizard inputs
 *  changed since — retries never fork the config. The replaced row is stopped
 *  (a refused start persists nothing) and has no runs to lose. */
async function ensureFreshCreated(): Promise<SetupInfo> {
  if (created.value !== null && createdInput.value !== JSON.stringify(wizardInput())) {
    // A staged transfer still owns live node jobs; deleting the row would
    // cascade its record away and leave the downloads running (a later
    // Stage transfers then fails with "busy: a job is already running").
    if (activeTransfer.value !== null && activeTransfer.value.status === "running") {
      await cancelTransfer(activeTransfer.value.id).catch(() => {});
    }
    activeTransfer.value = null;
    await deleteSetup(created.value.id);
    created.value = null;
  }
  if (created.value === null) {
    created.value = await createSetup(wizardInput());
    createdInput.value = JSON.stringify(wizardInput());
  }
  return created.value;
}

/** Serving port — the script owns it; Irori needs it for probes and env. */
const wizardPort = ref(8080);
/** IRI-082: staged-recipe draft notice shown in the wizard. */
const draftNotice = ref<string | null>(null);

/**
 * IR-155: one head port hosts exactly one engine, so a second LIVE setup on the
 * same (head, port) is a config the platform cannot honour — the probe cannot
 * attribute the engine between them, and the phantom row's Stop kills the
 * sibling's engine. Warn where the port is typed; the server refuses the save.
 * An unmanaged engine answering the port is NOT reported: adopting one is the
 * intended flow (see onAdoptEngine).
 */
const portClash = computed<string | null>(() =>
  portClashMessage(setups.value, {
    editId: wizard.value.editId,
    headNodeId: wizard.value.headNodeId,
    port: wizardPort.value,
  }, nodeName),
);

async function loadPlacement(): Promise<void> {
  placementRows.value = null;
  if (wizard.value.model === "") return;
  try {
    const res = await fetchPlacement(wizard.value.model);
    const wanted = new Set(targetIds());
    placementRows.value = res.placements.filter((p) => wanted.has(p.node.id));
  } catch {
    placementRows.value = null; // model absent from the catalog — staged HF chain
  }
}

const staging = ref(false);

async function onStageTransfers(): Promise<void> {
  staging.value = true;
  wizardError.value = null;
  try {
    const setup = await ensureCreated();
    const missing = (placementRows.value ?? []).filter((p) => p.action !== "present").map((p) => p.node.id);
    if (missing.length === 0) {
      wizardError.value = "nothing to transfer — every node has the model";
      return;
    }
    activeTransfer.value = await createTransfer(setup.id, missing);
  } catch (err) {
    wizardError.value = err instanceof Error ? err.message : String(err);
  } finally {
    staging.value = false;
  }
}

async function onCancelTransfer(): Promise<void> {
  if (activeTransfer.value === null) return;
  try {
    await cancelTransfer(activeTransfer.value.id);
  } catch (err) {
    wizardError.value = err instanceof Error ? err.message : String(err);
  }
}

/** Live staged progress: pulls the transfer's stages from the server. */
async function refreshWizardTransfer(): Promise<void> {
  if (created.value === null || activeTransfer.value === null) return;
  try {
    const d = await fetchSetup(created.value.id);
    const t = d.transfers.find((x) => x.id === activeTransfer.value!.id);
    if (t) activeTransfer.value = t;
  } catch {
    /* transient — the next poll retries */
  }
}

/* Step 5 — create (if the placement step was skipped) and start. */

async function onFinish(): Promise<void> {
  busy.value = true;
  wizardError.value = null;
  try {
    if (wizard.value.editId !== null) {
      await patchSetup(wizard.value.editId, wizardInput());
    } else {
      const setup = await ensureFreshCreated();
      try {
        await startSetup(setup.id);
      } catch (err) {
        // The row was already persisted — a start refusal (e.g. MODEL_PATH
        // resolution) must not read as total loss (IR-76). The wizard stays
        // open: retry Create & start, or Save without starting to keep it.
        wizardError.value = `Setup saved — start failed: ${err instanceof Error ? err.message : String(err)}`;
        return;
      }
    }
    wizardOpen.value = false;
    await load();
  } catch (err) {
    wizardError.value = err instanceof Error ? err.message : String(err);
  } finally {
    busy.value = false;
  }
}

/** Step 5 — persist a new config without launching it (IR-76). */
async function onSaveOnly(): Promise<void> {
  busy.value = true;
  wizardError.value = null;
  try {
    await ensureFreshCreated();
    wizardOpen.value = false;
    await load();
  } catch (err) {
    wizardError.value = err instanceof Error ? err.message : String(err);
  } finally {
    busy.value = false;
  }
}

function fmtGiB(bytes: number | null): string {
  if (bytes === null) return "—";
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}
</script>

<template>
  <div class="page">
    <header class="pagehead">
      <div>
        <h1>Serve</h1>
        <p v-if="summaryLine !== ''">{{ summaryLine }}</p>
        <p v-else>Setups: model + nodes + your scripts. Irori validates, transfers, supervises — never edits your scripts.</p>
      </div>
      <div class="row">
        <a class="btn btn--ghost" :href="auditDomainHash('setup')" title="Audited setup actions">Audit</a>
        <button class="btn btn--primary" @click="openWizard()">New setup…</button>
      </div>
    </header>

    <p v-if="error" class="banner banner--warn">{{ error }}</p>
    <p v-else-if="actionError" class="banner banner--warn">{{ actionError }}</p>

    <!-- IR-152: probe truth, can never lie — every detected engine, managed
         or not. Serve used to say "stopped" while Overview called the same
         engine unmanaged; this section is the single source of both. -->
    <section v-if="runningNow.length > 0" class="stack" style="margin-bottom: 18px">
      <span class="label">Running now</span>
      <article v-for="row in runningNow" :key="row.key" class="card runnow">
        <div class="runnow__row">
          <span class="dot dot--ok" aria-hidden="true"></span>
          <span class="mono runnow__port">:{{ row.port }}</span>
          <strong>{{ row.model ?? "engine" }}</strong>
          <span class="chip">{{ row.backend }}</span>
          <span class="chip">{{ row.nodeName }}</span>
          <span v-if="row.decodeTps !== null" class="chip chip--ok">{{ row.decodeTps.toFixed(1) }} tok/s</span>
          <!-- IRI-191: the node's agent says who launched it. -->
          <span v-if="row.origin === 'external'" class="chip chip--warn" title="The process on this port was not launched by Irori">started outside Irori</span>
          <span class="grow"></span>
          <div class="row">
            <template v-if="row.managedSetupId !== null">
              <button class="bs-link" @click="openManaged(row)">managed · {{ row.managedName }}</button>
            </template>
            <template v-else-if="row.adoptSetupId !== null">
              <button
                class="btn btn--secondary btn--sm"
                :disabled="adoptingId !== null"
                @click="onArmAdopt(row.adoptSetupId)"
              >
                {{ adoptingId === row.adoptSetupId ? "Adopting…" : armedAdopt === row.adoptSetupId ? `Confirm — ${row.adoptName}'s token and stop script will apply` : `Adopt into ${row.adoptName}…` }}
              </button>
            </template>
            <template v-else>
              <span class="chip chip--muted">unmanaged</span>
              <button class="btn btn--secondary btn--sm" @click="onAdopt(row)">Adopt</button>
            </template>
          </div>
        </div>
      </article>
    </section>

    <p v-if="loading && setups.length === 0" class="faint">loading…</p>
    <p v-else-if="setups.length === 0" class="faint">no setups yet — the usual case is one head + one worker</p>

    <!-- IR-152: running first, then failed, then idle; stable by name. -->
    <section class="stack">
      <article v-for="setup in board" :key="setup.id" class="card setup" @click="openDetail(setup)">
        <div class="card__head setup__head">
          <div class="row" style="min-width: 0">
            <span class="setup__name">{{ setup.name }}</span>
            <span v-if="stateChip(setup).label !== ''" class="chip" :class="stateChip(setup).cls">
              <span class="dot" :class="stateChip(setup).dot" aria-hidden="true"></span>
              {{ stateChip(setup).label }}
            </span>
            <!-- IR-152: the head node line already carries :port — the meta is
                 kind only (port was shown twice per card). -->
            <span class="setup__meta">{{ setup.kind }}</span>
          </div>
          <div class="setup__actions" @click.stop>
            <button
              v-if="setup.status === 'stopped' || setup.status === 'failed'"
              class="btn btn--secondary btn--sm"
              :disabled="startingId !== null || stoppingId !== null"
              @click="onStart(setup)"
            >
              {{ startingId === setup.id ? "Starting…" : "Start" }}
            </button>
            <button
              v-if="externalEngine(setup) !== null"
              class="btn btn--secondary btn--sm"
              :disabled="adoptingId !== null"
              @click="onArmAdopt(setup.id)"
            >
              {{ adoptingId === setup.id ? "Adopting…" : armedAdopt === setup.id ? "Confirm — this setup's token and stop script will apply" : "Adopt…" }}
            </button>
            <button
              v-if="setup.status === 'starting' || setup.status === 'running' || canStop(setup)"
              class="bs-link bs-link--thread"
              :class="{ 'is-armed': armedStop === setup.id }"
              :disabled="stoppingId !== null"
              @click="onArmStop(setup)"
            >
              {{ stoppingId === setup.id ? "Stopping…" : armedStop === setup.id ? "Confirm stop" : "Stop…" }}
            </button>
            <button class="bs-link" @click="openDurableLogs(setup)">Logs</button>
            <button class="bs-link" @click="openDetail(setup)">Details</button>
          </div>
        </div>
        <div class="card__body" style="padding-top: 10px">
          <div class="member-rows">
            <div v-for="line in setupNodeLines(setup, nodes, { decodeTps: decodeTps(setup), probeSees: probeSees(setup) })" :key="line.nodeId" class="member">
              <span class="dot" :class="line.cls.includes('ok') ? 'dot--ok' : line.cls.includes('warn') ? 'dot--warn' : line.cls.includes('halt') || line.cls.includes('muted') ? 'dot--halt' : 'dot--run'" aria-hidden="true"></span>
              <span class="member__name">{{ line.label }}</span>
              <span class="member__lat" :class="{ faint: line.cls.includes('muted') || line.cls.includes('halt') }">{{ line.detail }}</span>
            </div>
          </div>
          <div v-if="selected !== null && selected.id === setup.id && latestStages.length > 0 && (setup.status === 'starting' || setup.status === 'running')" class="stages">
            <div v-for="(stage, i) in latestStages" :key="i" class="stage">
              <span>{{ stage.label }}</span>
              <div class="bar"><div class="bar__fill" :style="{ width: `${stagePercent(stage)}%` }"></div></div>
              <span class="val">{{ stageVal(stage) }}</span>
            </div>
          </div>
          <!-- IR-152 (P2): failed reads warn with the reason visible on the
               card, not only in a faint subline. IR-221: held-banner idiom
               (glyph, reason, remediation). -->
          <div v-if="setup.status === 'failed' && setup.lastError !== null" class="fail-alert">
            <span class="dot dot--warn" aria-hidden="true"></span>
            <div class="fail-alert__text">
              <span class="fail-alert__title">{{ setup.lastError }}</span>
              <span class="fail-alert__body">Fix the cause, then Start — Irori re-validates the scripts on the head at every launch.</span>
            </div>
          </div>
          <!-- IR-221: foreign = the screen's one held chip + banner-style
               alert (v11-serve panel 4); the plain subline would duplicate it. -->
          <div v-if="setup.health === 'foreign'" class="banner banner--warn setup__alert">
            <span class="dot dot--warn" aria-hidden="true"></span>
            <span>{{ setupSubline(setup) }}</span>
          </div>
          <!-- IRI-191: its model is being served, but not by an engine Irori started. -->
          <div v-if="externalEngine(setup) !== null" class="banner banner--warn setup__alert">
            <span class="dot dot--warn" aria-hidden="true"></span>
            <span>external engine serving {{ externalEngine(setup)!.model }} on :{{ setup.port }} — started outside Irori. Adopt it to manage it here.</span>
          </div>
          <p v-if="setupSubline(setup) !== '' && setup.status !== 'failed' && setup.health !== 'foreign'" class="stat__sub" style="margin-top: 8px">{{ setupSubline(setup) }}</p>
        </div>
      </article>
    </section>

    <!-- Setup detail drawer: engine log, placement history, edit/duplicate/remove.
         IR-152: focus-trapped + Escape-closable (v-dialog), aria-modal, the
         Start/Stop the card has are reachable from the header, and failed
         shows its reason next to the state chip. -->
    <div v-if="selected !== null" class="drawer-scrim" v-scrim-close="closeDetail">
      <aside class="drawer" role="dialog" aria-modal="true" aria-label="Setup details" v-dialog="closeDetail">
        <div class="row row--between setup__drawerhead">
          <div class="row row--wrap">
            <span class="setup__name">{{ selected.name }}</span>
            <span v-if="stateChip(selected).label !== ''" class="chip" :class="stateChip(selected).cls">
              <span class="dot" :class="stateChip(selected).dot" aria-hidden="true"></span>
              {{ stateChip(selected).label }}
            </span>
            <span class="setup__meta">{{ selected.kind }}</span>
          </div>
          <div class="setup__actions">
            <button
              v-if="selected.status === 'stopped' || selected.status === 'failed'"
              class="btn btn--secondary btn--sm"
              :disabled="startingId !== null || stoppingId !== null"
              @click="onStart(selected)"
            >
              {{ startingId === selected.id ? "Starting…" : "Start" }}
            </button>
            <button
              v-if="selected.status === 'starting' || selected.status === 'running' || canStop(selected)"
              class="bs-link bs-link--thread"
              :class="{ 'is-armed': armedStop === selected.id }"
              :disabled="stoppingId !== null"
              @click="onArmStop(selected)"
            >
              {{ stoppingId === selected.id ? "Stopping…" : armedStop === selected.id ? "Confirm stop" : "Stop…" }}
            </button>
            <button class="iconbtn" aria-label="Close details" @click="closeDetail">✕</button>
          </div>
        </div>
        <div v-if="selected.status === 'failed' && selected.lastError !== null" class="fail-alert">
          <span class="dot dot--warn" aria-hidden="true"></span>
          <div class="fail-alert__text">
            <span class="fail-alert__title">{{ selected.lastError }}</span>
            <span class="fail-alert__body">Fix the cause, then Start — Irori re-validates the scripts on the head at every launch.</span>
          </div>
        </div>
        <p v-if="detailError" class="banner banner--warn">{{ detailError }}</p>
        <div class="stack" style="overflow: auto">
          <dl class="kv">
            <dt>model</dt><dd class="mono">{{ selected.model }}</dd>
            <dt>nodes</dt><dd>{{ setupNodeLines(selected, nodes, { probeSees: probeSees(selected) }).map((l) => l.label).join(" · ") }}</dd>
            <dt>scripts</dt><dd class="mono" style="overflow-wrap: anywhere;">{{ formatCommand(selected.scriptStart, selected.scriptStartArgs) }} <span class="faint">start</span> · {{ formatCommand(selected.scriptStop, selected.scriptStopArgs) }} <span class="faint">stop</span></dd>
            <dt>bearer token</dt><dd>{{ selected.apiKeySet ? "set" : "none" }} <span class="faint">· for Irori’s probe and benchmarks</span></dd>
            <dt>env</dt><dd>{{ [selected.env.modelName ? "MODEL_NAME" : null, selected.env.port && !selected.captureProxy ? "PORT" : null, selected.env.extraArgs !== "" ? "EXTRA_ARGS" : null, selected.env.modelPath ? "MODEL_PATH" : null].filter(Boolean).join(" · ") || "none" }}{{ selected.captureProxy ? " · capture on" : "" }}{{ selected.bodyRetention ? " · bodies kept" : "" }}</dd>
          </dl>

          <!-- IR-152: the label says what it is (frames stream into telemetry
               since IR-147); the empty state explains what to expect. -->
          <div>
            <span class="label">Engine log</span>
            <div class="log" style="margin-top: 8px; max-height: 220px">
              <div v-if="logLines.length === 0" class="faint">{{ engineLogEmptyText(selected) }}</div>
              <div v-for="line in logLines.slice(-120)" :key="line.seq"><span class="dim">{{ fmtTime(line.ts) }}</span> {{ line.line }}</div>
            </div>
          </div>

          <div>
            <span class="label">Placement</span>
            <div class="stack" style="margin-top: 8px">
              <div v-if="latestStages.length === 0" class="faint">no transfers recorded</div>
              <div v-for="(stage, i) in latestStages" :key="i" class="row row--between">
                <span class="row">
                  <span class="dot" :class="stage.status === 'succeeded' ? 'dot--ok' : stage.status === 'failed' || stage.status === 'canceled' ? 'dot--warn' : 'dot--run'" aria-hidden="true"></span>
                  <span class="mono">{{ stage.label }}</span>
                </span>
                <span class="chip" :class="stage.status === 'succeeded' ? 'chip--ok' : stage.status === 'failed' || stage.status === 'canceled' ? 'chip--warn' : 'chip--muted'">{{ stage.status }}{{ stage.progress?.percent != null ? ` · ${Math.round(stage.progress.percent)}%` : "" }}</span>
              </div>
            </div>
          </div>

          <div class="row setup__drawerfoot">
            <button class="btn btn--secondary" @click="openWizard(selected); closeDetail()">Edit…</button>
            <button class="btn btn--secondary" @click="onDuplicate(selected); closeDetail()">Duplicate…</button>
            <button class="bs-link bs-link--thread" :class="{ 'is-armed': armedStop === `rm-${selected.id}` }" :disabled="removingId !== null" @click="onRemove(selected)">{{ removingId === selected.id ? "Removing…" : armedStop === `rm-${selected.id}` ? "Confirm remove" : "Remove…" }}</button>
          </div>
        </div>
      </aside>
    </div>

    <!-- Setup wizard: type → model → scripts → placement → review -->
    <div v-if="wizardOpen" class="drawer-scrim" v-scrim-close="closeWizard">
      <div class="wizard" role="dialog" aria-modal="true" aria-label="New setup wizard" v-dialog="closeWizard">
        <div class="card__head wizard__head">
          <div class="row"><h3>{{ wizard.editId !== null ? "Edit setup" : "New setup" }}</h3><span class="mono faint">nothing runs until you launch</span></div>
          <button class="iconbtn" aria-label="Close wizard" @click="closeWizard">✕</button>
        </div>
        <!-- IR-152: dots navigate back to visited steps. -->
        <div class="steps" aria-label="Wizard progress">
          <button
            v-for="(label, i) in STEPS"
            :key="label"
            type="button"
            class="step-dot step-dot--btn"
            :class="{ 'is-done': i + 1 < step, 'is-cur': i + 1 === step, 'is-locked': i + 1 > maxVisited }"
            :disabled="i + 1 > maxVisited"
            @click="gotoStep(i + 1)"
          ><i></i>{{ label }}</button>
        </div>

        <section v-show="step === 1" class="step card__body">
          <div class="stack">
            <div class="bs-field">
              <label class="bs-field__label">Config name (optional — defaults to the model name)</label>
              <div class="bs-field__box"><input v-model="wizard.name" class="bs-field__input" type="text" placeholder="(model name)" /></div>
            </div>
            <div class="stack" style="gap: 8px">
              <label class="pick" :class="{ 'is-on': wizard.kind === 'single' }"><input v-model="wizard.kind" type="radio" value="single" name="wtype" /> <strong>Single node</strong><div class="stat__sub">one node serves; the usual case</div></label>
              <label class="pick" :class="{ 'is-on': wizard.kind === 'cluster' }"><input v-model="wizard.kind" type="radio" value="cluster" name="wtype" /> <strong>Cluster (head + workers)</strong><div class="stat__sub">sharded / multi-node serving · up to 8 nodes</div></label>
            </div>
            <div class="bs-field">
              <label class="bs-field__label">Head node</label>
              <select v-model="wizard.headNodeId" class="select">
                <option v-for="n in nodes" :key="n.id" :value="n.id">{{ n.name }} · {{ n.kind }}{{ n.online ? "" : " (offline)" }}</option>
              </select>
            </div>
            <div v-if="wizard.kind === 'cluster'" class="bs-field"><label class="bs-field__label">Workers</label>
              <div class="stack" style="gap: 6px">
                <label v-for="n in nodes.filter((x) => x.id !== wizard.headNodeId && x.kind !== 'nas')" :key="n.id" class="pick" :class="{ 'is-on': wizard.workerIds.includes(n.id), 'is-capped': !wizard.workerIds.includes(n.id) && wizard.workerIds.length >= workerCap }">
                  <input type="checkbox" :checked="wizard.workerIds.includes(n.id)" :disabled="!wizard.workerIds.includes(n.id) && wizard.workerIds.length >= workerCap" @change="wizard.workerIds.includes(n.id) ? (wizard.workerIds = wizard.workerIds.filter((x) => x !== n.id)) : wizard.workerIds.length < workerCap && wizard.workerIds.push(n.id)" />
                  {{ n.name }} · {{ n.kind }}{{ n.online ? "" : " (offline)" }}
                </label>
              </div>
              <!-- IR-152: the 8th click used to be silently ignored. -->
              <p v-if="workerHint !== null" class="stat__sub">{{ workerHint }}</p>
            </div>
          </div>
        </section>

        <section v-show="step === 2" class="step card__body">
          <div class="stack">
            <div class="bs-field bs-field--mono">
              <div class="bs-field__box"><input v-model="modelSearch" class="bs-field__input" type="search" placeholder="Search the NAS catalog…" @input="onModelSearch" /></div>
            </div>
            <div class="pick-grid" style="max-height: 340px; overflow-y: auto">
              <label v-for="m in modelChoices" :key="m.name" class="pick" :class="{ 'is-on': wizard.model === m.name }">
                <input type="radio" name="wmodel" :checked="wizard.model === m.name" @change="onPickModel(m.name)" />
                <span style="flex: 1; min-width: 0;">
                  <strong>{{ m.name }}</strong> <span class="chip">{{ m.runtime }}</span> <span class="chip">{{ fmtGiB(m.bytes) }}</span>
                  <span class="stat__sub mono" style="display: block; overflow-wrap: anywhere;">{{ m.repository }}</span>
                </span>
              </label>
              <p v-if="modelChoices.length === 0" class="faint">no catalog matches — the exact HF repo id can be typed below for a chained download</p>
            </div>
            <div class="bs-field bs-field--mono">
              <label class="bs-field__label">Model (catalog name or HF repo id)</label>
              <div class="bs-field__box"><input v-model="wizard.model" class="bs-field__input" /></div>
            </div>
            <div class="bs-field bs-field--mono">
              <label class="bs-field__label">Serving port (script-defined; probed for health)</label>
              <div class="bs-field__box"><input v-model.number="wizardPort" class="bs-field__input" type="number" min="1" max="65535" /></div>
              <!-- IRI-186: a note, not an error — saving is never port-blocked; only Start is. -->
              <p v-if="portClash !== null" class="bs-field__hint">{{ portClash }}</p>
            </div>
          </div>
        </section>

        <section v-show="step === 3" class="step card__body">
          <div class="stack">
            <!-- IR-152: the old placeholder suggested ~ paths the head resolves
                 literally; tilde is rejected with an actionable message. -->
            <div class="bs-field bs-field--mono">
              <label class="bs-field__label">Scripts folder — absolute path on the head</label>
              <div class="bs-field__box" :class="{ 'is-invalid': folderPathError !== null }"><input v-model="wizard.recipeFolder" class="bs-field__input" placeholder="/home/you/developer/recipes/GLM-5.3-Flash-EXL3" /></div>
              <p v-if="folderPathError !== null" class="bs-field__hint field-error">{{ folderPathError }}</p>
            </div>
            <div class="cols cols-2" style="gap: 10px">
              <div class="bs-field bs-field--mono">
                <label class="bs-field__label">Start command</label>
                <div class="bs-field__box" :class="{ 'is-invalid': startPathError !== null }"><input v-model="wizard.startName" class="bs-field__input" placeholder="start.sh · or · engine/server/service.sh start" /></div>
                <p v-if="startPathError !== null" class="bs-field__hint field-error">{{ startPathError }}</p>
              </div>
              <div class="bs-field bs-field--mono">
                <label class="bs-field__label">Stop command — required</label>
                <div class="bs-field__box" :class="{ 'is-invalid': stopPathError !== null }"><input v-model="wizard.stopName" class="bs-field__input" placeholder="stop.sh · or · engine/server/service.sh stop" /></div>
                <p v-if="stopPathError !== null" class="bs-field__hint field-error">{{ stopPathError }}</p>
              </div>
            </div>
            <div class="row">
              <!-- IR-152: Next already validates on the head (test -x) before
                   saving; this re-checks without moving. -->
              <button class="btn btn--secondary btn--sm" :disabled="validating" @click="onValidate">{{ validating ? "validating…" : "Re-check scripts on head" }}</button>
              <template v-if="validation !== null">
                <span v-for="v in validation" :key="v.script" class="chip" :class="v.ok ? 'chip--ok' : 'chip--warn'">
                  <span class="dot" :class="v.ok ? 'dot--ok' : 'dot--warn'" aria-hidden="true"></span>
                  {{ v.ok ? "exists & executable" : v.error }}
                </span>
              </template>
            </div>
            <div class="bs-field"><label class="bs-field__label">Optional env exports for the scripts</label>
              <div class="env-grid">
                <label class="pick" :class="{ 'is-on': wizard.envModelName }"><input v-model="wizard.envModelName" type="checkbox" /> MODEL_NAME</label>
                <label class="pick" :class="{ 'is-on': wizard.envPort }"><input v-model="wizard.envPort" type="checkbox" /> PORT</label>
                <label class="pick" :class="{ 'is-on': wizard.envModelPath }"><input v-model="wizard.envModelPath" type="checkbox" /> MODEL_PATH <span class="stat__sub">via modelctl path --local</span></label>
                <label class="pick" :class="{ 'is-on': wizard.envExtraArgs }"><input v-model="wizard.envExtraArgs" type="checkbox" /> EXTRA_ARGS</label>
              </div>
              <div v-if="wizard.envExtraArgs" class="bs-field bs-field--mono" style="margin-top: 6px">
                <div class="bs-field__box"><input v-model="wizard.extraArgs" class="bs-field__input" placeholder="--thinking --vision …" /></div>
              </div>
              <label class="pick" :class="{ 'is-on': wizard.capture }" style="margin-top: 6px"><input v-model="wizard.capture" type="checkbox" @change="onCaptureToggle" /> Capture usage <span class="stat__sub">agent proxies the LAN port, records per-request usage; the start script must honor $PORT.</span></label>
              <label v-if="wizard.capture" class="pick" :class="{ 'is-on': wizard.retain }" style="margin-top: 6px"><input v-model="wizard.retain" type="checkbox" /> Keep bodies <span class="stat__sub">stores deduped request/response bodies for chat reconstruction (capped).</span></label>
            </div>
            <!-- IRI-185 (ADR-0026): write-only. The field is never prefilled;
                 a stored token is only reported as present. -->
            <div class="bs-field bs-field--mono">
              <label class="bs-field__label" for="wizard-api-key">API bearer token — optional</label>
              <div class="bs-field__box" :class="{ 'is-invalid': apiKeyFieldError !== null }"><input id="wizard-api-key" v-model="wizard.apiKey" class="bs-field__input" type="password" autocomplete="new-password" spellcheck="false" :placeholder="wizard.apiKeyStored ? 'a token is stored — type a new one to replace it' : 'only if the engine’s API requires one'" /></div>
              <p v-if="apiKeyFieldError !== null" class="bs-field__hint field-error">{{ apiKeyFieldError }}</p>
              <p v-else class="bs-field__hint">Irori sends it as <span class="mono">Authorization: Bearer …</span> on its own calls to this engine: the health probe and benchmarks. Stored encrypted and never shown again. It is not passed to the scripts, and your own clients still send theirs.</p>
              <p v-if="wizard.apiKeyNotCopied" class="bs-field__hint">The original setup’s token is not copied — enter it again if this copy needs one.</p>
              <label v-if="wizard.apiKeyStored && wizard.apiKey.trim() === ''" class="pick" :class="{ 'is-on': wizard.apiKeyClear }" style="margin-top: 6px"><input v-model="wizard.apiKeyClear" type="checkbox" /> Remove the stored token</label>
            </div>
          </div>
        </section>

        <section v-show="step === 4" class="step card__body">
          <div class="stack">
            <!-- IR-152: state-shaped vocabulary shared with the Models page
                 (placementChip) — raw verbs read as two meanings of one concept. -->
            <dl v-if="placementRows !== null" class="kv">
              <template v-for="row in placementRows" :key="row.node.id">
                <dt>{{ row.node.name }} · {{ row.node.role }}</dt>
                <dd>
                  <span class="chip" :class="placementChip(row.action).cls">{{ placementChip(row.action).label }}</span>
                  <template v-if="row.reason !== null"> {{ row.reason }}</template>
                  <template v-if="row.bytes !== null"> · {{ fmtGiB(row.bytes) }}</template>
                </dd>
              </template>
            </dl>
            <p v-else class="stat__sub">{{ wizard.model }} is absent from the NAS catalog — staging will chain the HF download (NAS first, then the cluster).</p>
            <div v-for="row in capacityRows" :key="row.node.id" class="row row--between" style="margin-top: 6px">
              <span class="stat__sub">{{ row.node.name }}: {{ row.reason }}</span>
              <button class="btn btn--secondary btn--sm" @click="openHygiene(row.node.id, row.node.name)">
                Clean up disk<template v-if="(hygieneOffers.get(row.node.id) ?? 0) > 0"> — est. +{{ fmtGiB(hygieneOffers.get(row.node.id) ?? 0) }}</template>
              </button>
            </div>
            <div class="row row--between">
              <span class="stat__sub">missing models are copied to the nodes in staged progress — Start runs whenever you launch it.</span>
              <button class="btn btn--secondary btn--sm" :disabled="staging" @click="onStageTransfers">{{ staging ? "staging…" : "Stage transfers" }}</button>
            </div>
            <div v-if="activeTransfer !== null" class="stack">
              <div v-for="(stage, i) in activeTransfer.stages" :key="i" class="stage">
                <span>{{ stage.label }}</span>
                <div class="bar"><div class="bar__fill" :style="{ width: `${stagePercent(stage)}%` }"></div></div>
                <span class="val">{{ stageVal(stage) }}</span>
              </div>
              <div class="row row--between">
                <span class="stat__sub">transfer {{ activeTransfer.status }}</span>
                <button v-if="activeTransfer.status === 'running'" class="bs-link bs-link--thread" @click="onCancelTransfer">Cancel transfer</button>
              </div>
            </div>
          </div>
        </section>

        <section v-show="step === 5" class="step card__body">
          <div class="stack" style="gap: 14px">
            <div>
              <!-- IR-152: this is a configuration summary, not what runs now. -->
              <p class="stat__sub" style="margin: 0 0 4px"><strong>Configuration</strong></p>
              <dl class="kv">
                <dt>name</dt><dd>{{ wizard.name.trim() || wizard.model }}</dd>
                <dt>model</dt><dd class="mono">{{ wizard.model }}</dd>
                <dt>type</dt><dd>{{ wizard.kind === "cluster" ? "cluster" : "single node" }}</dd>
                <template v-if="wizard.kind === 'cluster'">
                  <dt>head</dt><dd><span class="chip">{{ nodeName(wizard.headNodeId) }}</span></dd>
                  <dt>workers</dt><dd><span v-for="id in wizard.workerIds" :key="id" class="chip" style="margin-right: 4px">{{ nodeName(id) }}</span><span v-if="wizard.workerIds.length === 0" class="faint">none</span></dd>
                </template>
                <template v-else>
                  <dt>node</dt><dd><span class="chip">{{ nodeName(wizard.headNodeId) }}</span></dd>
                </template>
              </dl>
            </div>
            <div>
              <p class="stat__sub" style="margin: 0 0 4px"><strong>Port and health</strong></p>
              <dl class="kv">
                <dt>port</dt><dd>{{ wizardPort }} <span class="faint">· probed for health</span></dd>
                <dt>bearer token</dt><dd>{{ apiKeyReviewText(apiKeyDraft) }}</dd>
              </dl>
              <p v-if="portClash !== null" class="stat__sub faint" style="margin: 4px 0 0">{{ portClash }}</p>
            </div>
            <div>
              <p class="stat__sub" style="margin: 0 0 4px"><strong>Scripts</strong></p>
              <dl class="kv">
                <dt>start</dt><dd class="mono" style="overflow-wrap: anywhere;">{{ composedStart }}<template v-if="startCommand.args.length > 0"> <span class="faint">with {{ startCommand.args.length === 1 ? "argument" : "arguments" }}</span> <span v-for="(arg, i) in startCommand.args" :key="i" class="chip">{{ arg }}</span></template></dd>
                <dt>stop</dt><dd class="mono" style="overflow-wrap: anywhere;">{{ composedStop }}<template v-if="stopCommand.args.length > 0"> <span class="faint">with {{ stopCommand.args.length === 1 ? "argument" : "arguments" }}</span> <span v-for="(arg, i) in stopCommand.args" :key="i" class="chip">{{ arg }}</span></template> <span class="faint">(re-checked at every start)</span></dd>
              </dl>
            </div>
            <div>
              <p class="stat__sub" style="margin: 0 0 4px"><strong>Environment</strong></p>
              <p style="margin: 0">
                <template v-if="envChips.length === 0"><span class="faint">no env exports, no capture</span></template>
                <span v-for="c in envChips" :key="c" class="chip mono" style="margin: 0 4px 4px 0">{{ c }}</span>
              </p>
            </div>
          </div>
        </section>

        <!-- IR-152: the error sits above the footer, next to the fields it
             refers to (it used to render below the sticky footer, far away). -->
        <p v-if="draftNotice" class="banner" style="margin: 0 16px 10px">{{ draftNotice }}</p>
        <p v-if="wizardError" class="banner banner--warn" style="margin: 0 16px 10px">{{ wizardError }}</p>

        <div class="card__head wizard__foot">
          <span class="stat__sub">step {{ step }} of 5</span>
          <div class="row">
            <button v-if="step > 1" class="btn btn--secondary btn--sm" @click="prevStep">Back</button>
            <button v-if="step === 5 && wizard.editId === null" class="btn btn--secondary btn--sm" :disabled="busy" @click="onSaveOnly">{{ busy ? "working…" : "Save without starting" }}</button>
            <button v-if="step < 5" class="btn btn--primary btn--sm" :disabled="validating" @click="nextStep">{{ validating && step === 3 ? "checking…" : `Next · ${STEPS[step]}` }}</button>
            <button v-else class="btn btn--primary btn--sm" :disabled="busy" @click="onFinish">{{ busy ? "working…" : wizard.editId !== null ? "Save" : "Create & start" }}</button>
          </div>
        </div>
      </div>
    </div>
  </div>

  <CleanupDrawer v-if="hygieneNode !== null" :node-id="hygieneNode.id" :node-name="hygieneNode.name" @close="closeHygiene" />
</template>


<style scoped>
/* IR-221 · DS v1.1 skin. Page-local classes only — the tokens/primitives
   (card/chip/dot/btn/bs-field/bs-link/banner/drawer/kv/log/bar) live in
   assets/irori.css. No box-shadow, no hardcoded color; thread only as a
   line/live/warn state. */

.setup {
  cursor: pointer;
}

/* v1.1 panel title (bs-panel__title) + mono meta (bs-panel__meta). */
.setup__name {
  font-size: var(--fs-stat);
  font-weight: 600;
  letter-spacing: -0.01em;
  line-height: 1.2;
  min-width: 0;
}
.setup__meta {
  font-family: var(--font-mono);
  font-size: var(--fs-data-sm);
  color: var(--ink-3);
  white-space: nowrap;
}
.setup__actions {
  display: flex;
  align-items: center;
  gap: 14px;
}
.setup__actions .bs-link:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
/* Armed = the second step of arm-then-confirm: underline the thread link. */
.setup__actions .is-armed,
.setup__drawerfoot .is-armed {
  text-decoration: underline;
  text-underline-offset: 3px;
}

/* IR-152: Running-now rows — probe truth, dense one-liner per engine. */
.runnow {
  cursor: default;
}
.runnow__row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  padding: 12px 18px;
}
.runnow__port {
  color: var(--muted);
}

/* Member rows (v1.1 bs-row idiom): glyph | name | state/rate. */
.member-rows {
  display: flex;
  flex-direction: column;
}
.member {
  display: grid;
  grid-template-columns: 14px minmax(0, 1fr) auto;
  gap: 12px;
  align-items: center;
  padding: 11px 2px;
  border-top: 1px solid var(--rule);
}
.member:first-child {
  border-top: 0;
}
.member__name {
  font-size: var(--fs-ui);
  line-height: 1.3;
  min-width: 0;
  overflow-wrap: anywhere;
}
.member__lat {
  font-family: var(--font-mono);
  font-size: var(--fs-data);
  white-space: nowrap;
  text-align: right;
  font-variant-numeric: tabular-nums;
}

/* Staged-transfer rows: label line, bar + mono progress/rate/ETA below —
   the same shape the shared ≤720 body .stage rule already pins. */
.stages {
  margin-top: 8px;
  display: grid;
  gap: 10px;
}
.stage {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 4px 12px;
  align-items: center;
}
.stage > :first-child {
  grid-column: 1 / -1;
}
.val {
  font-family: var(--font-mono);
  font-size: var(--fs-data-sm);
  color: var(--muted);
  text-align: right;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

/* IR-152: the failure reason reads as a held banner — alert idiom (glyph,
   reason, remediation), thread border + wash. */
.fail-alert {
  display: grid;
  grid-template-columns: 12px minmax(0, 1fr);
  gap: 12px;
  margin: 10px 0 0;
  padding: 10px 12px;
  border: 1px solid var(--thread);
  background: var(--thread-wash);
  border-radius: var(--radius-sm);
}
.fail-alert > .dot--warn {
  color: var(--thread);
  margin-top: 5px;
}
.fail-alert__text {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.fail-alert__title {
  font-size: var(--fs-ui);
  font-weight: 500;
  line-height: 1.35;
  color: var(--ink);
  overflow-wrap: anywhere;
}
.fail-alert__body {
  font-size: var(--fs-small);
  line-height: 1.45;
  color: var(--ink-2);
}

/* Foreign: the screen's one held chip + banner-style alert (v11-serve #4). */
.setup__alert {
  margin: 10px 0 0;
}
.setup__alert .dot--warn {
  color: var(--thread);
  margin-top: 5px;
}

.field-error {
  margin: 0;
  font-size: var(--fs-small);
  color: var(--thread-ink);
}
.bs-field__box.is-invalid {
  border-bottom-color: var(--thread);
}
.bs-field__box.is-invalid:focus-within {
  border-bottom-color: var(--thread);
}

/* Detail drawer chrome (surface, rule-2 border, radius, scrim) is shared;
   only the head hairline + footer tap floors are page-local. */
.setup__drawerhead {
  padding-bottom: 12px;
  margin-bottom: 12px;
  border-bottom: 1px solid var(--rule);
}
.setup__drawerfoot .bs-link {
  min-height: 44px;
}

.wizard {
  width: min(720px, 100%);
  max-height: 92vh;
  overflow: auto;
  background: var(--surface);
  border: 1px solid var(--rule-2);
  border-radius: var(--radius-panel);
  padding-bottom: 4px;
}
/* IRI-042: the wizard chrome stays pinned while the step body scrolls. */
.wizard__head {
  position: sticky;
  top: 0;
  z-index: 2;
  background: var(--surface);
}
.wizard__foot {
  position: sticky;
  bottom: 0;
  z-index: 2;
  background: var(--surface);
  border-top: 1px solid var(--rule);
  border-bottom: 0;
}
.steps {
  display: flex;
  gap: var(--space-2);
  padding: 12px 16px;
  border-bottom: 1px solid var(--rule);
  align-items: center;
}
.step-dot {
  display: flex;
  align-items: center;
  gap: 6px;
  font-family: var(--font-mono);
  font-size: var(--fs-label-sm);
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--faint);
}
.step-dot i {
  width: 8px;
  height: 8px;
  border: 1.5px solid var(--rule-2);
  border-radius: 50%;
  display: inline-block;
}
.step-dot.is-done i {
  background: var(--ink);
  border-color: var(--ink);
}
.step-dot.is-cur {
  color: var(--ink);
}
.step-dot.is-cur i {
  border-color: var(--ink);
}
.step-dot + .step-dot::before {
  content: "—";
  color: var(--rule-2);
  margin: 0 6px;
}
/* IR-152: dots became navigation buttons — keep the span's look, drop the
 * chrome, and grey the not-yet-visited ones. */
.step-dot--btn {
  background: none;
  border: 0;
  padding: 0;
  font: inherit;
  cursor: pointer;
}
.step-dot--btn:disabled,
.step-dot--btn.is-locked {
  cursor: default;
  opacity: 0.55;
}
.pick.is-capped {
  opacity: 0.55;
  cursor: not-allowed;
}
/* IRI-051: the model picker scans two columns at a glance instead of one
 * tall radio card per model; rows keep the .pick chrome. */
.pick-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
  align-content: start;
}
.pick-grid .pick {
  align-items: flex-start;
}
/* IRI-051: env exports as a compact two-column checkbox grid. */
.env-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
  align-content: start;
}
@media (max-width: 720px) {
  .pick-grid,
  .env-grid {
    grid-template-columns: 1fr;
  }
}
</style>
