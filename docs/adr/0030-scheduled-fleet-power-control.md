# ADR-0030: Scheduled fleet power control and the inference-activity guard

- **Status:** Proposed
- **Date:** 2026-12-02 (revised the same day after the adversarial review of IR-351)
- **Decision owners:** operator
- **Scope:** Hub scheduler, hub-to-agent power frames, agent privilege use, serving restore after a power cycle
- **Tags:** power, scheduler, agent, security, serving, websocket
- **Supersedes:** None
- **Superseded by:** None

## Context

Epic IR-351 lets the operator shut the Spark fleet down every night and power it back on in the morning, skipping nodes that are serving inference, then bringing back the models that were serving. Until now every power action needed a human click on an armed two-step route (IRI-068). A schedule removes that click: the hub powers hardware off on its own. That is a new trust and safety boundary, and the power-on path is hardware-specific.

The IR-352 spike (DGX Spark, GB10, DGX OS build 2026-01-26, kernel 7.0.0-1025-nvidia, BIOS S0QKT0EA) found:

- Wake-on-LAN does **not** wake a Spark from poweroff, even with `Wake-on: g` set and NetworkManager persisting `magic`.
- `rtcwake` is unavailable: the EFI RTC exposes no `wakealarm`.
- The **ACPI Time and Alarm Device** (`ACPI000E`, kernel `acpi_tad`) does wake a Spark from full poweroff: `echo 180 > /sys/bus/platform/devices/ACPI000E:00/ac_alarm`, power off, and the node booted about 180 s later with `ac_status = 0x02` (timer wake).

## Decision drivers

- A node that is serving must not be powered off under a user.
- Nothing may power off the hub itself, or the power-on can never happen.
- The power-on must work on the hardware the fleet actually has.
- Old agents must never do something more destructive than they were asked (a restart turning into a shutdown, a shutdown without the promised wake).
- A hub restart, a bad settings row or a missing signal must fail towards "do nothing", not towards "power off".

## Considered options

### Option 1: Hub sends Wake-on-LAN at the power-on time

Simple and hardware-neutral in principle, but IR-352 proved it does not work on DGX Spark. Rejected for Sparks; the existing `/wake` route stays for hosts that honour it.

### Option 2: Agent arms the node's ACPI wake timer just before the scheduled shutdown (chosen)

The hub computes the seconds until the next power-on time in the hub timezone and sends them with the shutdown. The agent writes them to the ACPI TAD `ac_alarm`, reads them back, and only then powers off. Works from full poweroff (IR-352). The hub loses control of the wake time once the node is off, which is acceptable for a daily schedule.

### Option 3: Suspend (S3) and wake by LAN

Often better supported by NICs, but not tested, and DGX OS headless suspend has known problems (forum reports). The GPU driver must also resume cleanly. Rejected.

### Option 4: Smart plug per node

Hardware-neutral, but a new integration and new devices; a hard power cut on a running node. Kept as a follow-up for hardware without a wake timer.

### Option 5: Add a `reboot` flag to the existing `node-shutdown` frame

Rejected for restart (IR-355): an old agent's schema strips the unknown flag and powers off instead. The same reasoning drives the capability rule below.

## Decision

1. **Scheduling lives on the hub.** A setting `power.schedule` holds `{enabled, shutdownAt, wakeAt | null, nodeIds}`. Times are `HH:MM` in the hub timezone (`hub.timezone`, default UTC, IR-359). A one-minute hub scheduler runs it. A run's window is the 2 hours after the latest shutdown instant (it may cross midnight), keyed by that instant's date. Run state (`power.schedule_state`) is persisted, so a hub restart neither repeats nor loses a day's run. Saving the schedule inside today's window marks today done, so a save never fires within the minute. A node removed from the schedule (or disabled) while it is retried is left alone.
2. **Targets** are the selected nodes that are enabled Sparks and are not the machine the hub runs on (`fleet-power.ts`, the same rule as the fleet routes). A node is the hub's machine when its host is loopback in any form (`127.0.1.1` included), one of the hub process's addresses, or listed in `IRORI_HUB_NODES` (needed when the hub runs in a container, which cannot see its host). A node whose host name does not resolve is left out too (fail closed).
3. **Inference-activity guard.** A node is busy when, in the last 10 minutes, its LLM probe reported running or waiting requests, its generated-token counter rose, or its capture proxy reported a request or one in flight — or when it belongs to a running setup with a busy member (a cluster worker reports no traffic; its head does). The hub keeps only the last-active time per node in memory (never persisted, per the IR-326 ephemeral rule). After a hub start, every node counts as active until 10 minutes have passed, so a restart cannot make a busy node look idle. A busy node is retried every 5 minutes until 2 hours after the shutdown time, then skipped for the day; every skip and give-up is recorded in the event feed. Active jobs (transfers, benchmarks) are not part of the guard (operator decision, 2026-12-02).
4. **Power-on uses the node's ACPI wake timer.** The `node-shutdown` frame gains an optional `wakeInS`. The agent arms `ac_alarm`, reads it back, and powers off only if the timer is armed; if arming fails it does **not** power off and acks the error. The hub sends `wakeInS` only to agents whose hello reports `timedWake: true` (the agent sets it when the ACPI TAD exposes `ac_alarm` and its capabilities report AC wake); a wake-timed shutdown for an agent without it is refused, never downgraded to a plain shutdown. The scheduler checks the capability first: a node without it gets the shutdown only, and the schedule shows "no power-on" for it.
5. **Serving restore.** Before a scheduled shutdown or a fleet restart, the hub records the setups running on each node (`power.restore`: per setup, the nodes it spans and, per power-cycled node, the record time). Once every node it spans is online, each power-cycled node has said hello since its record, and the row no longer claims to be running, the hub starts it through the normal setup start path and clears the record. A node whose dispatch was refused, failed or found it offline is forgotten (it never went down); an operator stop through the API drops the setup's record. A manual shutdown restores nothing. A record older than 24 hours is dropped.
6. **Every action is attributed.** Scheduled dispatches carry the origin `schedule` and write one audit row per node (actor `hub`, action `node.shutdown.schedule`, outcome).

## Consequences

### Positive

- Nightly power savings without a person present, and no node is cut off mid-request.
- Power-on works on the hardware the fleet has, without new devices.
- The hub cannot schedule its own host off.

### Negative

- The hub powers hardware off unattended: a wrong schedule takes the fleet down every day until someone notices. The schedule is off by default and visible in the Power panel with its next run.
- The wake time is fixed when the node goes down; changing `wakeAt` after the shutdown does not move that night's wake.
- Engines started by hand are not restored (only Irori setups are).

### Risks and mitigations

- **Activity signal missing** (an engine without metrics and without the capture proxy): the node can look idle while serving. Mitigation: the confirm UI and docs say which signals count; the operator chooses the nodes in the schedule.
- **Firmware update removes or changes the ACPI TAD**: the agent's hello drops `timedWake`, and the hub stops sending `wakeInS` and shows "no power-on" for that node.
- **Hub down at the shutdown time**: the run happens when the hub comes back, until the 2-hour cut-off; after that the day is skipped.
- **Clock or timezone change (DST)**: times are resolved with `Intl` in the hub timezone each minute; the wake delay is computed from real UTC instants, so DST nights are 23 or 25 hours long, as expected.

## Implementation and validation

- IR-360: schedule setting, scheduler, activity tracker, `wakeInS` frame field, `timedWake` capability, Schedule section in the Power panel. Tests: busy skip and retry, cut-off, hub-restart warm-up, Sparks only, DST across a non-UTC zone, wake arm failure leaves the node on.
- IR-361: restore record, restore on hello, 24-hour expiry, manual shutdown restores nothing.
- Fleet validation: one scheduled cycle on a Spark with a short `wakeAt`, recording `ac_status = 0x02` after the wake and the setups restored.

## Revisit triggers

- Fleet hardware that has no ACPI TAD, or a DGX OS/BIOS release where WoL from poweroff starts working.
- A request to restore engines started outside Irori.
- A need to keep nodes up while transfers or benchmarks run.

## References

- Epic IR-351; stories IR-352 (spike), IR-355, IR-356, IR-358, IR-359, IR-360, IR-361
- `tasks/research-fleet-power-lifecycle.md` (IR-352 spike results)
- ADR-0003 (privileged agent), ADR-0006 (telemetry pipeline), ADR-0029 (engine metrics sources)
