import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { WebSocket } from "ws";
import { SCHEMA_VERSION, llmLivePortSchema } from "@irori/core";
import { createActivityTracker } from "../src/activity.js";
import { createAgentHub, type AgentHubDeps } from "../src/hub.js";
import { createRings } from "../src/rings.js";
import { listen, makeFakeStore, makeSseSpy, nextMessage, opened } from "./helpers.js";

/**
 * IR-355 / IR-360: power frames over the real hub socket. The hub sends
 * `wakeInS` only to an agent that announced `timedWake` (an older agent
 * would drop it and power off with no wake), refuses a reboot to an agent
 * without `reboot`, and feeds llm-live activity to the guard.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

async function setup() {
  const fake = makeFakeStore();
  const created = await fake.store.create({ name: "spark1", kind: "spark", role: "head", host: "spark1.local" });
  const { sse } = makeSseSpy();
  let t = 0;
  const activity = createActivityTracker(() => t);
  const deps: AgentHubDeps = {
    store: fake.store,
    llmStore: fake.llmStore,
    rings: createRings(),
    sse,
    activity,
    getCadenceMs: () => 2000,
    serverVersion: "test-server",
    jobEvents: { onOutput: async () => {}, onDone: async () => {}, onCatalog: async () => {} },
    setupEvents: { onAck: async () => {}, onEvent: async () => {}, onLog: async () => {}, onValidateResult: () => {} },
    benchEvents: { onProgress: () => {}, onDone: async () => {} },
  };
  const hub = createAgentHub(deps);
  const server: Server = createServer();
  hub.attach(server);
  const port = await listen(server);
  cleanups.push(() => {
    hub.stop();
    server.close();
    server.closeAllConnections();
  });
  async function connect(caps: Record<string, boolean>): Promise<WebSocket> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/agent-ws`);
    await opened(ws);
    ws.send(JSON.stringify({ type: "hello", schemaVersion: SCHEMA_VERSION, agentVersion: "0.15.0", token: created.token, hostname: "spark1", ...caps }));
    await nextMessage(ws); // hello-ok
    await nextMessage(ws); // config-update
    cleanups.push(() => ws.close());
    return ws;
  }
  return { hub, id: created.id, connect, activity, setNow: (ms: number) => void (t = ms) };
}

/** Answer the next node-shutdown/node-reboot frame with an ok ack; resolve with the frame. */
function ackNext(ws: WebSocket, ack: string): Promise<Record<string, unknown>> {
  return nextMessage(ws).then((raw) => {
    const frame = raw as Record<string, unknown>;
    ws.send(JSON.stringify({ type: ack, id: frame.id, ok: true, error: null }));
    return frame;
  });
}

describe("hub power frames", () => {
  it("sends wakeInS to an agent with timedWake", async () => {
    const { hub, id, connect } = await setup();
    const ws = await connect({ timedWake: true, reboot: true });
    const frame = ackNext(ws, "node-shutdown-ack");
    const ack = await hub.shutdownNode(id, 10, "schedule", 28_800);
    expect(ack?.ok).toBe(true);
    expect(await frame).toMatchObject({ type: "node-shutdown", graceS: 10, origin: "schedule", wakeInS: 28_800 });
  });

  it("refuses a wake-timed shutdown for an agent without timedWake — never powers it off with no wake", async () => {
    const { hub, id, connect } = await setup();
    const ws = await connect({});
    let got = false;
    ws.on("message", () => void (got = true));
    const ack = await hub.shutdownNode(id, 10, "schedule", 28_800);
    expect(ack).toMatchObject({ ok: false });
    await new Promise((r) => setTimeout(r, 30));
    expect(got).toBe(false);
  });

  it("still sends a plain shutdown to an agent without timedWake", async () => {
    const { hub, id, connect } = await setup();
    const ws = await connect({});
    const frame = ackNext(ws, "node-shutdown-ack");
    expect((await hub.shutdownNode(id, 10, "web"))?.ok).toBe(true);
    expect(await frame).not.toHaveProperty("wakeInS");
  });

  it("sends node-reboot only to an agent with the reboot capability", async () => {
    const { hub, id, connect } = await setup();
    const old = await connect({});
    expect(hub.supportsReboot(id)).toBe(false);
    expect(await hub.rebootNode(id, 10, "web")).toBeNull();
    old.close();
    await new Promise((r) => setTimeout(r, 20));
    const ws = await connect({ reboot: true });
    const frame = ackNext(ws, "node-reboot-ack");
    expect((await hub.rebootNode(id, 10, "web"))?.ok).toBe(true);
    expect(await frame).toMatchObject({ type: "node-reboot", graceS: 10 });
  });

  it("feeds llm-live requests to the activity guard", async () => {
    const { id, connect, activity, setNow } = await setup();
    setNow(20 * 60_000); // past the warm-up window
    const ws = await connect({});
    expect(activity.isBusy(id)).toBe(false);
    const port = llmLivePortSchema.parse({ port: 8081, windowSec: 60, inFlight: 1, requests: 1, errors: 0, timedRequests: 0, decodeRequests: 0, prefillRequests: 0 });
    ws.send(JSON.stringify({ type: "llm-live", schemaVersion: SCHEMA_VERSION, agentVersion: "0.15.0", ports: [port] }));
    await new Promise((r) => setTimeout(r, 20));
    expect(activity.isBusy(id)).toBe(true);
  });
});
