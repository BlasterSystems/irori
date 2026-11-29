import { isLoopbackHost } from "@irori/core";
import { LlmPortProbe } from "./llm-probe.js";

/** One port to probe, with the bearer token to present there (if any). */
export interface ProbeTarget {
  host: string;
  port: number;
  apiKey?: string;
}

/**
 * The agent's live LLM probes, one per host:port. Surviving ports keep their
 * detection cache and counter windows across config-update rebuilds.
 *
 * IRI-185 (ADR-0026): each probe is built with the bearer token of its port.
 * Tokens live in this object's memory only — the hub re-sends them in every
 * config-update, and nothing here writes them to disk or to a log line.
 */
export class LlmProbeSet {
  private readonly probes = new Map<string, LlmPortProbe>();
  /** The token each live probe was built with (undefined = none). */
  private readonly builtWith = new Map<string, string | undefined>();
  private readonly keyByPort = new Map<number, string>();

  constructor(
    private readonly make: (target: ProbeTarget) => LlmPortProbe = (target) =>
      new LlmPortProbe({
        port: target.port,
        host: target.host,
        ...(target.apiKey === undefined ? {} : { apiKey: target.apiKey }),
      }),
  ) {}

  /** Makes the live set match `targets` exactly. */
  ensure(targets: readonly ProbeTarget[]): void {
    const wanted = new Set(targets.map((t) => `${t.host}:${t.port}`));
    for (const key of [...this.probes.keys()]) {
      if (!wanted.has(key)) {
        this.probes.delete(key);
        this.builtWith.delete(key);
      }
    }
    this.keyByPort.clear();
    for (const target of targets) {
      const key = `${target.host}:${target.port}`;
      if (target.apiKey !== undefined) this.keyByPort.set(target.port, target.apiKey);
      // A probe holds its token for life, so a changed (or cleared) token
      // replaces the probe; its rate windows restart, which is harmless.
      if (!this.probes.has(key) || this.builtWith.get(key) !== target.apiKey) {
        this.probes.set(key, this.make(target));
        this.builtWith.set(key, target.apiKey);
      }
    }
  }

  all(): LlmPortProbe[] {
    return [...this.probes.values()];
  }

  /** The token for a port under test (benchmarks); null = none configured. */
  apiKeyFor(port: number): string | null {
    return this.keyByPort.get(port) ?? null;
  }
}

/**
 * Server assignment extended by the agent's own IRORI_LLM_TARGETS (the env
 * host wins per port). A token belongs to the hub's assignment for that port
 * and is kept only while the probe targets this node itself: a port the hub
 * or the environment points at another host never carries a token issued for
 * a local engine.
 */
export function mergeProbeTargets(
  server: readonly ProbeTarget[],
  envTargets: ReadonlyArray<{ host: string; port: number }>,
): ProbeTarget[] {
  const hostByPort = new Map<number, string>();
  const keyByPort = new Map<number, string>();
  for (const p of server) {
    hostByPort.set(p.port, p.host);
    if (p.apiKey !== undefined && isLoopbackHost(p.host)) keyByPort.set(p.port, p.apiKey);
  }
  for (const t of envTargets) hostByPort.set(t.port, t.host);
  return [...hostByPort].map(([port, host]) => {
    const apiKey = isLoopbackHost(host) ? keyByPort.get(port) : undefined;
    return apiKey === undefined ? { host, port } : { host, port, apiKey };
  });
}

/**
 * The token for a benchmark's target. Benchmarks run against this node's own
 * engine (the hub forces `host` to loopback), so a config naming any other
 * host gets no token: a token issued for a local engine is never sent to a
 * different machine.
 */
export function benchApiKey(config: Record<string, unknown>, probes: Pick<LlmProbeSet, "apiKeyFor">): string | null {
  const host = config.host;
  if (host !== undefined && (typeof host !== "string" || !isLoopbackHost(host))) return null;
  return typeof config.port === "number" ? probes.apiKeyFor(config.port) : null;
}
