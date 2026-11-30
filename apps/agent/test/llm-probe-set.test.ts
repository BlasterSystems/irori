import { describe, expect, it } from "vitest";
import type { LlmPortProbe } from "../src/llm-probe.js";
import { benchApiKey, LlmProbeSet, mergeProbeTargets, type ProbeTarget } from "../src/llm-probe-set.js";

/** A probe set whose probes are plain markers recording what built them. */
function tracked(): { set: LlmProbeSet; built: ProbeTarget[] } {
  const built: ProbeTarget[] = [];
  const set = new LlmProbeSet((target) => {
    built.push({ ...target });
    return { target } as unknown as LlmPortProbe;
  });
  return { set, built };
}

describe("LlmProbeSet (IRI-185)", () => {
  it("builds a probe with its port's token and keeps it while nothing changes", () => {
    const { set, built } = tracked();
    const targets = [
      { host: "127.0.0.1", port: 8080, apiKey: "sk-one" },
      { host: "127.0.0.1", port: 8081 },
    ];
    set.ensure(targets);
    const first = set.all();
    set.ensure(targets.map((t) => ({ ...t })));
    expect(set.all()).toEqual(first);
    expect(set.all()[0]).toBe(first[0]);
    expect(built).toEqual(targets);
    expect(set.apiKeyFor(8080)).toBe("sk-one");
    expect(set.apiKeyFor(8081)).toBeNull();
  });

  it("replaces the probe when the token changes or is cleared, without an agent restart", () => {
    const { set, built } = tracked();
    set.ensure([{ host: "127.0.0.1", port: 8080, apiKey: "sk-old" }]);
    const old = set.all()[0];
    set.ensure([{ host: "127.0.0.1", port: 8080, apiKey: "sk-new" }]);
    expect(set.all()[0]).not.toBe(old);
    expect(built[1]).toEqual({ host: "127.0.0.1", port: 8080, apiKey: "sk-new" });
    expect(set.apiKeyFor(8080)).toBe("sk-new");

    set.ensure([{ host: "127.0.0.1", port: 8080 }]);
    expect(built[2]).toEqual({ host: "127.0.0.1", port: 8080 });
    expect(set.apiKeyFor(8080)).toBeNull();

    set.ensure([]);
    expect(set.all()).toEqual([]);
  });

  it("the real probe sends the token as a bearer header", async () => {
    const seen: Array<Record<string, string>> = [];
    const set = new LlmProbeSet();
    set.ensure([{ host: "127.0.0.1", port: 1, apiKey: "sk-real" }]);
    const probe = set.all()[0] as unknown as { fetchImpl: typeof fetch; probe: (detectOnly: boolean) => Promise<unknown> };
    probe.fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      seen.push({ ...(init?.headers as Record<string, string>) });
      return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    await probe.probe(true);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((h) => h.Authorization === "Bearer sk-real")).toBe(true);
  });
});

describe("mergeProbeTargets (IRI-185)", () => {
  it("keeps the hub's token on its own assignment and adds env-only ports without one", () => {
    expect(
      mergeProbeTargets([{ host: "127.0.0.1", port: 8080, apiKey: "sk" }], [{ host: "127.0.0.1", port: 9000 }]),
    ).toEqual([
      { host: "127.0.0.1", port: 8080, apiKey: "sk" },
      { host: "127.0.0.1", port: 9000 },
    ]);
    // The env names the same host for that port: still the same engine.
    expect(mergeProbeTargets([{ host: "127.0.0.1", port: 8080, apiKey: "sk" }], [{ host: "127.0.0.1", port: 8080 }])).toEqual([
      { host: "127.0.0.1", port: 8080, apiKey: "sk" },
    ]);
  });

  it("never sends a hub-issued token to a host the environment redirected the port to", () => {
    expect(mergeProbeTargets([{ host: "127.0.0.1", port: 8080, apiKey: "sk" }], [{ host: "10.0.0.9", port: 8080 }])).toEqual([
      { host: "10.0.0.9", port: 8080 },
    ]);
  });

  it("treats both loopback spellings as this node, and drops a token the hub assigned to another host", () => {
    expect(mergeProbeTargets([{ host: "127.0.0.1", port: 8080, apiKey: "sk" }], [{ host: "localhost", port: 8080 }])).toEqual([
      { host: "localhost", port: 8080, apiKey: "sk" },
    ]);
    expect(mergeProbeTargets([{ host: "10.0.0.9", port: 8080, apiKey: "sk" }], [])).toEqual([{ host: "10.0.0.9", port: 8080 }]);
    // …even when the environment then points the port back at this node.
    expect(mergeProbeTargets([{ host: "10.0.0.9", port: 8080, apiKey: "sk" }], [{ host: "127.0.0.1", port: 8080 }])).toEqual([
      { host: "127.0.0.1", port: 8080 },
    ]);
  });
});

describe("benchApiKey (IRI-185)", () => {
  const probes = { apiKeyFor: (port: number) => (port === 8080 ? "sk" : null) };
  it("uses the port's token for a loopback benchmark only", () => {
    expect(benchApiKey({ port: 8080, host: "127.0.0.1" }, probes)).toBe("sk");
    expect(benchApiKey({ port: 8080 }, probes)).toBe("sk");
    expect(benchApiKey({ port: 8081, host: "127.0.0.1" }, probes)).toBeNull();
    expect(benchApiKey({ port: 8080, host: "localhost" }, probes)).toBe("sk");
    expect(benchApiKey({ port: 8080, host: "LocalHost" }, probes)).toBe("sk");
    expect(benchApiKey({ port: 8080, host: "[::1]" }, probes)).toBe("sk");
    // Fail closed on everything else, including forms that merely look local.
    for (const host of ["::1", "0.0.0.0", "127.0.0.2", "localhost."]) expect(benchApiKey({ port: 8080, host }, probes)).toBeNull();
    expect(benchApiKey({ port: 8080, host: "10.0.0.9" }, probes)).toBeNull();
    expect(benchApiKey({ port: 8080, host: 127 }, probes)).toBeNull();
    expect(benchApiKey({ port: "8080" }, probes)).toBeNull();
  });
});
