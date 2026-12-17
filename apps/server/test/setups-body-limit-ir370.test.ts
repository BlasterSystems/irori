import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { createApp, type AppDeps } from "../src/app.js";
import { createRings } from "../src/rings.js";
import { createSseHub } from "../src/sse.js";
import type { SetupsService } from "../src/setups-service.js";

/** IR-370: a patch within the documented variable limits is never too large,
 *  and a refused one says which variable and why. */
function appWith(patch: SetupsService["patch"]) {
  return createApp({
    getStore: () => null,
    getSetups: () => ({ get: async () => null, patch }) as unknown as SetupsService,
    rings: createRings(),
    sse: createSseHub({ heartbeatMs: 0 }),
    dbHealthy: async () => true,
    version: "0.0.0",
    tag: null,
    staticDir: null,
  } as unknown as AppDeps);
}

describe("setup variables over HTTP (IR-370)", () => {
  it("accepts 32 variables at their limits, even \\u-escaped", async () => {
    const custom = Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`V${i}_`.padEnd(128, "X"), "語".repeat(1024)]));
    let seen: unknown = null;
    const app = appWith(async (_id, input) => {
      seen = input.env?.custom;
      return {} as never;
    });
    const body = JSON.stringify({ env: { custom } }).replace(/語/g, "\\u8a9e");
    const res = await request(app).patch(`/api/v1/setups/${randomUUID()}`).set("content-type", "application/json").send(body);
    expect(res.status).toBe(200);
    expect(seen).toEqual(custom);
  });

  it("answers 400 naming the variable and the reason", async () => {
    const app = appWith(async () => {
      throw new Error("must not be reached");
    });
    const res = await request(app).patch(`/api/v1/setups/${randomUUID()}`).send({ env: { custom: { LD_PRELOAD: "/x.so" } } });
    expect(res.status).toBe(400);
    expect(res.body.issues).toEqual([{ path: "env.custom.LD_PRELOAD", message: expect.stringMatching(/^LD_PRELOAD: /) }]);
  });
});
