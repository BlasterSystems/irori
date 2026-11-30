import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import { CaptureProxy, computeLiveStats, pushLiveRecord, pruneLiveRecords, type LiveRecord } from "../src/index.js";

/** IR-325: the proxy's live window. */

const BASE: LiveRecord = {
  atMs: 60_000,
  startedAtMs: 59_000,
  ttftMs: 100,
  decodeTps: 100,
  completionTokens: 10,
  computedPromptTokens: 0,
  failed: false,
};

function record(overrides: Partial<LiveRecord> = {}): LiveRecord {
  return { ...BASE, ...overrides };
}

function push(records: LiveRecord[], overrides: Partial<LiveRecord>[]): void {
  for (const o of overrides) pushLiveRecord(records, record(o));
}

describe("computeLiveStats", () => {
  it("counts in-flight requests from open captures", () => {
    const stats = computeLiveStats([], 60_000, 120_000, [119_000, 119_500]);
    expect(stats.inFlight).toBe(2);
  });

  it("computes true percentiles over the window", () => {
    const records: LiveRecord[] = [];
    push(records, [100, 200, 300, 400].map((ttftMs, i) => ({ ttftMs, atMs: 60_000 + i, startedAtMs: 60_000 + i - ttftMs })));
    const stats = computeLiveStats(records, 60_000, 61_000);
    expect(stats.timedRequests).toBe(4);
    expect(stats.ttftP50Ms).toBe(200); // nearest-rank: ceil(0.5*4)=2 → 2nd of [100,200,300,400]
    expect(stats.ttftP95Ms).toBe(400); // ceil(0.95*4)=4
  });

  it("weights the per-stream rate by completion tokens", () => {
    const records: LiveRecord[] = [
      record({ atMs: 60_000, decodeTps: 100, completionTokens: 10 }),
      record({ atMs: 60_100, decodeTps: 50, completionTokens: 90 }),
    ];
    expect(computeLiveStats(records, 60_000, 61_000).decodeTpsPerStream).toBe(55);
    expect(computeLiveStats(records, 60_000, 61_000).decodeRequests).toBe(2);
  });

  it("derives the endpoint aggregate from tokens over the window", () => {
    const records: LiveRecord[] = [
      record({ atMs: 60_000, completionTokens: 600, decodeTps: null }),
      record({ atMs: 60_100, completionTokens: 600, decodeTps: 42 }),
    ];
    const stats = computeLiveStats(records, 60_000, 60_500);
    expect(stats.decodeTpsTotal).toBe(20); // 1200 tokens / 60 s
    expect(stats.decodeTpsPerStream).toBe(42);
  });

  it("estimates prefill only from uncontended requests", () => {
    const records: LiveRecord[] = [
      // Clean window: nothing else overlaps [59_000, 60_000).
      record({ atMs: 60_000, startedAtMs: 59_000, ttftMs: 1000, computedPromptTokens: 1000 }),
      // Overlaps the first request's window in both directions → excluded,
      // and it excludes the third by the same rule.
      record({ atMs: 60_100, startedAtMs: 59_200, ttftMs: 900, computedPromptTokens: 5000 }),
      record({ atMs: 62_000, startedAtMs: 61_000, ttftMs: 1000, computedPromptTokens: 2000 }),
    ];
    const stats = computeLiveStats(records, 60_000, 62_500);
    expect(stats.prefillRequests).toBe(1); // only the third window is clean
    expect(stats.prefillTps).toBe(2000); // 2000 tokens over 1 s of TTFT
  });

  it("marks an open capture as contention for completed ones", () => {
    const records: LiveRecord[] = [record({ atMs: 60_000, startedAtMs: 59_000, ttftMs: 1000, computedPromptTokens: 1000 })];
    const stats = computeLiveStats(records, 60_000, 60_500, [59_200]);
    expect(stats.prefillRequests).toBe(0);
    expect(stats.prefillTps).toBeNull();
    expect(stats.inFlight).toBe(1);
  });

  it("ignores records outside the window", () => {
    const records: LiveRecord[] = [record({ atMs: 1_000 })];
    const stats = computeLiveStats(records, 60_000, 120_000);
    expect(stats.requests).toBe(0);
    expect(stats.decodeTpsTotal).toBeNull();
  });

  it("counts failures as errors without inventing rates", () => {
    const records: LiveRecord[] = [record({ atMs: 60_000, failed: true, decodeTps: null, completionTokens: 0 })];
    const stats = computeLiveStats(records, 60_000, 61_000);
    expect(stats.errors).toBe(1);
    expect(stats.decodeTpsPerStream).toBeNull();
  });
});

describe("live ring housekeeping", () => {
  it("drops records past the maximum age", () => {
    const records: LiveRecord[] = [record({ atMs: 1_000 }), record({ atMs: 200_000 })];
    pruneLiveRecords(records, 400_000);
    expect(records).toHaveLength(1);
    expect(records[0]!.atMs).toBe(200_000);
  });

  it("caps the ring drop-oldest", () => {
    const records: LiveRecord[] = [];
    for (let i = 0; i < 300; i += 1) pushLiveRecord(records, record({ atMs: i }));
    expect(records).toHaveLength(256);
    expect(records[0]!.atMs).toBe(44);
  });
});

describe("CaptureProxy.liveStats", () => {
  let engine: Server;
  let proxy: CaptureProxy;
  /** The engine holds its content chunks until this resolves. */
  let gate = Promise.withResolvers<void>();

  beforeAll(async () => {
    engine = createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": waiting\n\n");
      void gate.promise.then(() => {
        res.write('data: {"choices":[{"delta":{"content":"a"}}]}\n\n');
        setTimeout(() => {
          res.write('data: {"choices":[{"delta":{"content":"b"}}]}\n\n');
          res.write(
            'data: {"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":50}}\n\ndata: [DONE]\n\n',
          );
          res.end();
        }, 25);
      });
    });
    engine.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => engine.once("listening", resolve));
    const addr = engine.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;
    proxy = new CaptureProxy({
      listenPort: 0,
      targetHost: "127.0.0.1",
      targetPort: port,
      setupId: null,
      onEvent: () => {},
      log: () => {},
    });
    await proxy.start();
  });

  afterAll(async () => {
    await proxy.stop();
    await new Promise<void>((resolve) => engine.close(() => resolve()));
  });

  /** POST through the proxy; resolves with the response once headers arrive. */
  function postStreaming(body: string): Promise<{ res: IncomingMessage; ended: Promise<void> }> {
    const headers = Promise.withResolvers<IncomingMessage>();
    const ended = Promise.withResolvers<void>();
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: proxy.address!.port,
        method: "POST",
        path: "/v1/chat/completions",
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
      },
      (res) => {
        headers.resolve(res);
        // Flowing mode: without a reader the stream stays paused and 'end'
        // never fires.
        res.resume();
        res.on("end", ended.resolve);
      },
    );
    req.on("error", () => {});
    req.end(body);
    return headers.promise.then((res) => ({ res, ended: ended.promise }));
  }

  it("counts the open request, then the completed record", async () => {
    gate = Promise.withResolvers<void>();
    const body = JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], stream: true });
    const { ended } = await postStreaming(body);
    // The engine answered but no content chunk moved yet: 1 in flight, none done.
    const mid = proxy.liveStats();
    expect(mid.inFlight).toBe(1);
    expect(mid.requests).toBe(0);
    gate.resolve();
    await ended;
    const stats = proxy.liveStats(60_000);
    expect(stats.inFlight).toBe(0);
    expect(stats.requests).toBe(1);
    expect(stats.timedRequests).toBe(1);
    expect(stats.decodeTpsTotal).toBeGreaterThan(0);
    expect(stats.decodeTpsPerStream).toBeGreaterThan(0); // two deltas → a decode window
    expect(stats.prefillTps).toBeGreaterThan(0); // 1000 computed tokens, uncontended
  });

  it("never counts probe traffic", async () => {
    const probeDone = Promise.withResolvers<void>();
    const req = httpRequest({ host: "127.0.0.1", port: proxy.address!.port, path: "/v1/models" }, (res) => {
      res.resume();
      res.on("end", probeDone.resolve);
    });
    req.end();
    await probeDone.promise;
    expect(proxy.liveStats().requests).toBe(1);
  });
});
