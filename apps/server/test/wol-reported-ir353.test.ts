import { describe, expect, it } from "vitest";
import { createReportedWolService, type JsonSetting } from "../src/power-settings.js";
import type { ReportedWol } from "@irori/core";
import { resolveWakeMac } from "../src/wol.js";

/** IR-353: the wake target MAC and the persisted reported-MAC store. */

describe("resolveWakeMac", () => {
  it("prefers an explicit MAC, then the typed one, then the reported one", () => {
    expect(resolveWakeMac("aa:aa:aa:aa:aa:aa", "bb:bb:bb:bb:bb:bb", "cc:cc:cc:cc:cc:cc")).toBe("aa:aa:aa:aa:aa:aa");
    expect(resolveWakeMac(undefined, "BB-BB-BB-BB-BB-BB", "cc:cc:cc:cc:cc:cc")).toBe("bb:bb:bb:bb:bb:bb");
    expect(resolveWakeMac(undefined, null, "74:67:5f:78:8c:21")).toBe("74:67:5f:78:8c:21");
  });

  it("returns null when nothing usable is known", () => {
    expect(resolveWakeMac(undefined, null, null)).toBeNull();
    expect(resolveWakeMac("garbage", "", undefined)).toBeNull();
  });
});

function memorySetting(initial: ReportedWol = {}): JsonSetting<ReportedWol> & { writes: number } {
  let value = initial;
  const s = {
    writes: 0,
    get: async () => value,
    set: async (v: ReportedWol) => {
      s.writes += 1;
      value = v;
    },
  };
  return s;
}

describe("reported WoL store", () => {
  const id = "ce3a2638-1ae4-4882-8239-7bf17b8413fc";

  it("persists a node's reported MAC and reads it back", async () => {
    const store = memorySetting();
    const svc = createReportedWolService(store);
    await svc.note(id, "enP7s7", "74:67:5f:78:8c:21");
    expect(await createReportedWolService(store).macFor(id)).toBe("74:67:5f:78:8c:21");
  });

  it("writes only when the port changes (snapshots arrive every 2 s)", async () => {
    const store = memorySetting();
    const svc = createReportedWolService(store);
    for (let i = 0; i < 5; i++) await svc.note(id, "enP7s7", "74:67:5f:78:8c:21");
    expect(store.writes).toBe(1);
    await svc.note(id, "enP7s7", "74:67:5f:78:8c:99");
    expect(store.writes).toBe(2);
  });

  it("returns null for an unknown node", async () => {
    expect(await createReportedWolService(memorySetting()).macFor(id)).toBeNull();
  });
});
