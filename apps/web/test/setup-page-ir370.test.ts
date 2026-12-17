// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { mount, type VueWrapper } from "@vue/test-utils";
import { customEnvNameError, setupInfoSchema } from "@irori/core";
import { createSetup, customEnvPayload, customEnvRow, customEnvRowErrors, pageOf } from "../src/serve";
import { parseHash } from "../src/router";

/** IR-370: the full-page setup wizard and its Environment step. */

vi.mock("../src/live", async () => ({ live: (await import("./live-mock")).liveMock }));
vi.mock("../src/scrim", () => ({ vScrimClose: {} }));

const UUID = "11111111-1111-4111-8111-111111111111";
const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const tick = (ms = 40): Promise<void> => new Promise((r) => setTimeout(r, ms));

const row = setupInfoSchema.parse({
  id: UUID,
  name: "DeepSeek",
  kind: "single",
  model: "DeepSeek-V4.1-Flash-1017",
  port: 8081,
  headNodeId: UUID,
  scriptStart: "/r/start.sh",
  scriptStop: "/r/stop.sh",
  env: { port: true, custom: { DS_FEATURE: "on", TRICKY: "a b \"c\" x=y $HOME; id" } },
  status: "stopped",
  health: null,
  lastError: null,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
});
const node = {
  id: UUID, name: "dgx1", kind: "spark", role: "head", host: "dgx1.lan", enabled: true, agentVersion: "0.17.1", online: true, lastSeenAt: null,
  sortOrder: 0, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
};

let wrapper: VueWrapper | null = null;
afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.unstubAllGlobals();
  window.location.hash = "";
});

async function mountServe(setups = [row]): Promise<{ w: VueWrapper; saved: Array<{ method: string; url: string; body: Record<string, unknown> }> }> {
  const saved: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];
  vi.stubGlobal("EventSource", class { close(): void {} });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.endsWith("/validate-scripts")) return json({ results: [{ script: "/r/start.sh", ok: true }, { script: "/r/stop.sh", ok: true }] });
    if (method === "POST" || method === "PATCH") {
      saved.push({ method, url, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
      return json({ setup: row }, 201);
    }
    if (url === "/api/v1/setups") return json({ setups });
    if (url.startsWith("/api/v1/setups/")) return json({ setup: setups[0], transfers: [] });
    if (url === "/api/v1/nodes") return json([node]);
    return json({});
  }));
  const { default: ServeView } = await import("../src/components/ServeView.vue");
  wrapper = mount(ServeView as never, { props: { route: { recipeJob: null } }, attachTo: document.body } as never) as VueWrapper;
  await tick(80);
  return { w: wrapper, saved };
}

const button = (w: VueWrapper, text: string) => {
  const b = w.findAll("button").find((x) => x.text().startsWith(text));
  if (b === undefined) throw new Error(`no button "${text}"`);
  return b;
};
const visibleNames = (w: VueWrapper): string[] => w.findAll<HTMLInputElement>('input[aria-label="Variable name"]').map((i) => i.element.value);
const envOf = (body: Record<string, unknown>): unknown => (body.env as { custom?: unknown }).custom;

async function openFrom(w: VueWrapper, action: "Edit…" | "Duplicate…"): Promise<void> {
  await w.find(".setup").trigger("click");
  await tick();
  await button(w, action).trigger("click");
  await tick();
}

describe("custom variable rows", () => {
  it("uses the hub's own messages, marks repeats, and ignores untouched rows", () => {
    const rows = [customEnvRow("PATH", "/x"), customEnvRow(), customEnvRow(" OK ", "1"), customEnvRow("OK", "2"), customEnvRow("", "v"), customEnvRow("T", "a\u0007")];
    const errors = customEnvRowErrors(rows);
    expect(errors[0]).toBe(customEnvNameError("PATH"));
    expect(errors[1]).toBeNull();
    expect(errors[2]).toBeNull();
    expect(errors[3]).toBe("OK: set more than once");
    expect(errors[4]).toBe(customEnvNameError(""));
    expect(errors[5]).toMatch(/^T: the value/);
  });

  it("sends names trimmed and values exactly as typed", () => {
    expect(customEnvPayload([customEnvRow(" A ", "  two  words "), customEnvRow(), customEnvRow("EMPTY", "")])).toEqual({ A: "  two  words ", EMPTY: "" });
  });

  it("pages a list and clamps when it shrinks", () => {
    const list = Array.from({ length: 13 }, (_, i) => i);
    expect(pageOf(list, 2, 6)).toEqual({ rows: [12], page: 2, pages: 3, from: 13, to: 13, total: 13 });
    expect(pageOf(list.slice(0, 6), 2, 6)).toMatchObject({ page: 0, pages: 1, from: 1, to: 6 });
    expect(pageOf([], 0, 6)).toMatchObject({ rows: [], pages: 1, from: 0, to: 0, total: 0 });
  });

  it("a refused save names the reason, not just \"invalid request\"", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ error: "invalid request", issues: [{ path: "env.custom.PATH", message: "PATH: no" }] }, 400)));
    await expect(createSetup({} as never)).rejects.toThrow("invalid request: PATH: no");
  });
});

describe("setup page", () => {
  it("replaces the board, has its own address, and Back leaves it", async () => {
    expect(parseHash("#/serve/setup")).toEqual({ view: "serve" });
    const { w } = await mountServe();
    await button(w, "New setup…").trigger("click");
    await tick();
    expect(window.location.hash).toBe("#/serve/setup");
    expect(w.find(".setup-page").exists()).toBe(true);
    expect(w.find(".setup").exists()).toBe(false);
    window.location.hash = "#/serve";
    await tick();
    expect(w.find(".setup-page").exists()).toBe(false);
    await button(w, "New setup…").trigger("click");
    await tick();
    await button(w, "Cancel").trigger("click");
    await tick();
    expect(window.location.hash).toBe("#/serve");
    expect(w.find(".setup").exists()).toBe(true);
  });

  it("opens a new setup when loaded at its address", async () => {
    window.location.hash = "#/serve/setup";
    const { w } = await mountServe();
    expect(w.find(".setup-page h1").text()).toBe("New setup");
  });

  it("a recipe draft that arrives after leaving does not reopen Serve", async () => {
    const { w } = await mountServe();
    w.unmount();
    wrapper = null;
    let release = (): void => {};
    const held = new Promise<void>((r) => (release = r));
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).startsWith("/api/v1/recipes/drafts/")) return real(input, init);
      await held;
      return json({ name: "MIA", port: 8083, kind: "single", headNodeId: UUID, workerNodeIds: [], startupTimeoutMs: 900000, scriptStart: "start.sh", scriptStop: "stop.sh", recipeId: "mia" });
    }));
    const { default: ServeView } = await import("../src/components/ServeView.vue");
    const late = mount(ServeView as never, { props: { route: { recipeJob: "job-1" } } } as never);
    await tick();
    window.location.hash = "#/models";
    late.unmount();
    release();
    await tick();
    expect(window.location.hash).toBe("#/models");
  });

  it("Edit keeps the variables, blocks a refused one at Next, and saves the rest", async () => {
    const { w, saved } = await mountServe();
    await openFrom(w, "Edit…");
    for (const next of ["Next · Model", "Next · Scripts", "Next · Environment"]) {
      await button(w, next).trigger("click");
      await tick();
    }
    expect(visibleNames(w)).toEqual(["DS_FEATURE", "TRICKY"]);
    await button(w, "Add variable").trigger("click");
    await w.findAll('input[aria-label="Variable name"]')[2]!.setValue("HF_TOKEN");
    expect(w.text()).toContain(customEnvNameError("HF_TOKEN"));
    await button(w, "Next · Placement").trigger("click");
    await tick();
    expect(w.find(".setup-page__msg").text()).toContain("fix the marked variable");
    expect(w.find('[aria-current="step"]').text()).toBe("Environment");

    await w.findAll('input[aria-label="Variable name"]')[2]!.setValue("HF_HUB_OFFLINE");
    await w.find('input[aria-label="Value of HF_HUB_OFFLINE"]').setValue("1");
    await button(w, "Next · Placement").trigger("click");
    await tick();
    await button(w, "Next · Review").trigger("click");
    await tick();
    expect(w.text()).toContain("HF_HUB_OFFLINE=1");
    await button(w, "Save").trigger("click");
    await tick();
    const patch = saved.find((s) => s.method === "PATCH")!;
    expect(envOf(patch.body)).toEqual({ ...row.env.custom, HF_HUB_OFFLINE: "1" });
    expect(w.find(".setup-page").exists()).toBe(false);
  });

  it("removing every variable on Edit sends an empty map, which clears them", async () => {
    const { w, saved } = await mountServe();
    await openFrom(w, "Edit…");
    for (const next of ["Next · Model", "Next · Scripts", "Next · Environment"]) {
      await button(w, next).trigger("click");
      await tick();
    }
    await w.find('[aria-label="Remove DS_FEATURE"]').trigger("click");
    await w.find('[aria-label="Remove TRICKY"]').trigger("click");
    for (const next of ["Next · Placement", "Next · Review", "Save"]) {
      await button(w, next).trigger("click");
      await tick();
    }
    expect(envOf(saved.find((s) => s.method === "PATCH")!.body)).toEqual({});
  });

  it("Duplicate carries the variables into a new setup", async () => {
    const { w, saved } = await mountServe();
    await openFrom(w, "Duplicate…");
    for (const next of ["Next · Model", "Next · Scripts", "Next · Environment", "Next · Placement", "Next · Review", "Save without starting"]) {
      await button(w, next).trigger("click");
      await tick();
    }
    const post = saved.find((s) => s.method === "POST" && s.url === "/api/v1/setups")!;
    expect(post.body.name).toBe("DeepSeek (copy)");
    expect(envOf(post.body)).toEqual(row.env.custom);
  });

  it("pages 32 variables, stops at the limit, and Next jumps to the first bad row", async () => {
    const custom = Object.fromEntries(Array.from({ length: 31 }, (_, i) => [`V${i}`, "1"]));
    const { w } = await mountServe([{ ...row, env: { ...row.env, custom } }]);
    await openFrom(w, "Edit…");
    for (const next of ["Next · Model", "Next · Scripts", "Next · Environment"]) {
      await button(w, next).trigger("click");
      await tick();
    }
    await button(w, "Add variable").trigger("click");
    expect((button(w, "Add variable").element as HTMLButtonElement).disabled).toBe(true);
    expect(w.text()).toContain("32 of 32 used");
    expect(w.text()).toContain("31–32 of 32");
    const last = w.findAll('input[aria-label="Variable name"]').at(-1)!;
    await last.setValue("LD_PRELOAD");
    for (let i = 0; i < 5; i++) await w.find('[aria-label="Previous variables"]').trigger("click");
    expect(w.text()).toContain("1–6 of 32");
    await button(w, "Next · Placement").trigger("click");
    await tick();
    expect(visibleNames(w)).toContain("LD_PRELOAD");
  });

  it("a long value opens in full on Review and hands focus back", async () => {
    const value = "x".repeat(1024);
    const { w } = await mountServe([{ ...row, env: { ...row.env, custom: { LONG: value } } }]);
    await openFrom(w, "Edit…");
    for (const next of ["Next · Model", "Next · Scripts", "Next · Environment", "Next · Placement", "Next · Review"]) {
      await button(w, next).trigger("click");
      await tick();
    }
    const opener = w.find<HTMLButtonElement>(".review-env button");
    opener.element.focus();
    await opener.trigger("click");
    await tick();
    expect(w.find(".full-text").text()).toBe(`LONG=${value}`);
    expect(document.activeElement?.textContent).toContain("Back to Review");
    await button(w, "Back to Review").trigger("click");
    await tick();
    expect(document.activeElement).toBe(opener.element);
  });

  it("the setup detail lists the variables", async () => {
    const { w } = await mountServe();
    await w.find(".setup").trigger("click");
    await tick();
    expect(w.text()).toContain("DS_FEATURE=on");
  });

  it("Clean up on the placement step opens the cleanup drawer", async () => {
    const { w } = await mountServe();
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).startsWith("/api/v1/placement")
        ? json({ model: { name: row.model, bytes: 10 }, placements: [{ node: { id: UUID, name: "dgx1", kind: "spark", role: "head", host: "h" }, action: "unavailable", reason: "needs 10 bytes, only 5 free" }] })
        : real(input, init)));
    await openFrom(w, "Edit…");
    for (const next of ["Next · Model", "Next · Scripts", "Next · Environment", "Next · Placement"]) {
      await button(w, next).trigger("click");
      await tick();
    }
    await button(w, "Clean up").trigger("click");
    await tick();
    expect(w.findComponent({ name: "CleanupDrawer" }).exists()).toBe(true);
  });
});
