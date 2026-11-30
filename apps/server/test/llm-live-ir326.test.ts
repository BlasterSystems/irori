import { afterAll, afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { WebSocket } from "ws";
import { SCHEMA_VERSION, llmLivePortSchema } from "@irori/core";
import { createAgentHub, type AgentHubDeps } from "../src/hub.js";
import { createRings } from "../src/rings.js";
import { listen, makeFakeStore, makeSseSpy, nextMessage, opened } from "./helpers.js";

/** IR-326: the capture-proxy live block rides an ephemeral frame — SSE only,
 *  never a ring entry, the journal or llm_snapshots. */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

const PORT_FIXTURE = llmLivePortSchema.parse({
  port: 8081,
  windowSec: 60,
  inFlight: 2,
  requests: 9,
  errors: 0,
  timedRequests: 9,
  decodeRequests: 9,
  prefillRequests: 2,
  decodeTpsPerStream: 112.4,
  decodeTpsTotal: 118.9,
  ttftP50Ms: 400,
  ttftP95Ms: 900,
  prefillTps: 8360,
});

describe("agent hub llm-live frames (IR-326)", () => {
  async function setup() {
    const fake = makeFakeStore();
    const created = await fake.store.create({ name: "spark1", kind: "spark", role: "head", host: "spark1.local" });
    const { events, sse } = makeSseSpy();
    const deps: AgentHubDeps = {
      store: fake.store,
      llmStore: fake.llmStore,
      rings: createRings(),
      sse,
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
    return { created, events, fake, url: `ws://127.0.0.1:${port}/agent-ws` };
  }

  it("fans the frame out to SSE and never persists it", async () => {
    const { created, events, fake, url } = await setup();
    const ws = new WebSocket(url);
    await opened(ws);
    ws.send(JSON.stringify({ type: "hello", schemaVersion: SCHEMA_VERSION, agentVersion: "0.1.0", token: created.token, hostname: "spark1" }));
    await nextMessage(ws); // hello-ok
    await nextMessage(ws); // config-update

    ws.send(JSON.stringify({ type: "llm-live", schemaVersion: SCHEMA_VERSION, agentVersion: "0.1.0", ports: [PORT_FIXTURE] }));
    await new Promise((r) => setTimeout(r, 20));

    const frames = events.filter((e) => e.type === "llm-live");
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ nodeId: created.id, ports: [PORT_FIXTURE] });
    expect(fake.llmSnapshots).toEqual([]); // no storage, no rollup input
    ws.close();
  });
});
