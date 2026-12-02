import { describe, expect, it } from "vitest";
import { setupCoversPort, setupHeroRows } from "../src/overview";

type Snap = { detected: boolean; origin: string; originSetupId: string | null };
const snap = (o: Partial<Snap>): Snap => ({ detected: true, origin: "unknown", originSetupId: null, ...o });

describe("a setup's hero covers the engine Irori launched for it (IR-339)", () => {
  const setup = (status: string) => ({ id: "s1", status });

  it("covers a starting or running setup's port as before", () => {
    expect(setupCoversPort(setup("running"), null)).toBe(true);
    expect(setupCoversPort(setup("starting"), null)).toBe(true);
  });

  it("covers a lagging (stopped) setup when the agent names it as the launcher", () => {
    expect(setupCoversPort(setup("stopped"), snap({ origin: "irori", originSetupId: "s1" }))).toBe(true);
  });

  it("never claims an engine without that proof", () => {
    expect(setupCoversPort(setup("stopped"), null)).toBe(false);
    expect(setupCoversPort(setup("stopped"), snap({ origin: "irori", originSetupId: "other" }))).toBe(false);
    expect(setupCoversPort(setup("stopped"), snap({ origin: "external" }))).toBe(false);
    expect(setupCoversPort(setup("stopped"), snap({ origin: "unknown" }))).toBe(false);
    expect(setupCoversPort(setup("failed"), snap({ detected: false, origin: "irori", originSetupId: "s1" }))).toBe(false);
  });
});

describe("one hero per port, live rows first (IR-339 review F2)", () => {
  const row = (id: string, status: string, port = 8083) => ({ id, status, headNodeId: "dgx1", port });

  it("gives the card to a stopped launcher when nothing live covers its port", () => {
    const x = row("x", "stopped");
    const rows = setupHeroRows([x], () => snap({ origin: "irori", originSetupId: "x" }));
    expect(rows.map((r) => r.setup.id)).toEqual(["x"]);
  });

  it("never draws two cards for one engine when a sibling starts inside the stop grace", () => {
    // X was stopped; Y started on the same port while the probe still names X.
    const x = row("x", "stopped");
    const y = row("y", "starting");
    const rows = setupHeroRows([x, y], () => snap({ origin: "irori", originSetupId: "x" }));
    expect(rows.map((r) => r.setup.id)).toEqual(["y"]);
  });

  it("keeps unrelated ports and stopped rows without proof out", () => {
    const a = row("a", "running", 8081);
    const b = row("b", "stopped", 8082);
    const rows = setupHeroRows([b, a], (s) => (s.id === "a" ? snap({}) : null));
    expect(rows.map((r) => r.setup.id)).toEqual(["a"]);
  });
});
