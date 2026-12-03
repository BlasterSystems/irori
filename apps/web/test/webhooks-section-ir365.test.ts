// @vitest-environment happy-dom
import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HealthRule } from "@irori/core";

const api = vi.hoisted(() => ({
  fetchHealthRules: vi.fn(),
  putHealthRule: vi.fn(),
}));

vi.mock("../src/api", () => api);

import WebhooksSection from "../src/components/settings/WebhooksSection.vue";

function rule(index: number, hasWebhook = false): HealthRule {
  return {
    id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    name: `Rule ${index}`,
    metric: "gpu_temp_c",
    op: "gte",
    threshold: 90,
    severity: "warn",
    scope: "node",
    cooldownSec: 300,
    enabled: true,
    hasWebhook,
  };
}

/** IR-365: one editor at a time, two-step clear, show-all disclosure. */
describe("WebhooksSection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.fetchHealthRules.mockResolvedValue(Array.from({ length: 10 }, (_, i) => rule(i, i === 0)));
    api.putHealthRule.mockImplementation(async (id: string, patch: { webhookUrl: string | null }) => ({
      ...rule(Number(id.slice(-2)), patch.webhookUrl !== null),
      id,
    }));
  });

  it("shows eight rows and expands to all rules", async () => {
    const wrapper = mount(WebhooksSection);
    await flushPromises();

    expect(wrapper.findAll("li")).toHaveLength(8);
    const more = wrapper.findAll("button").find((button) => button.text().startsWith("Show all"));
    expect(more).toBeDefined();
    await more!.trigger("click");
    expect(wrapper.findAll("li")).toHaveLength(10);
  });

  it("keeps a single row editor open", async () => {
    const wrapper = mount(WebhooksSection);
    await flushPromises();

    const setButtons = () => wrapper.findAll("button").filter((button) => button.text() === "Set webhook");
    await setButtons()[0]!.trigger("click");
    expect(wrapper.findAll("input[type='url']")).toHaveLength(1);
    await setButtons()[0]!.trigger("click");
    expect(wrapper.findAll("input[type='url']")).toHaveLength(1);
    expect(wrapper.findAll("li")[0]!.find("input").exists()).toBe(false);
  });

  it("saves a URL and then clears it in two steps", async () => {
    const wrapper = mount(WebhooksSection);
    await flushPromises();

    await wrapper.findAll("button").find((button) => button.text() === "Set webhook")!.trigger("click");
    await wrapper.find("input[type='url']").setValue("https://example.test/hook");
    await wrapper.find("form").trigger("submit");
    await flushPromises();

    expect(api.putHealthRule).toHaveBeenCalledWith(expect.any(String), { webhookUrl: "https://example.test/hook" });

    // Rule 0 already had a channel; the first click only arms the confirm.
    const clear = wrapper.findAll("button").find((button) => button.text() === "Clear");
    expect(clear).toBeDefined();
    await clear!.trigger("click");
    expect(api.putHealthRule).toHaveBeenCalledTimes(1);
    expect(wrapper.findAll("button").some((button) => button.text() === "Confirm clear")).toBe(true);

    const confirm = wrapper.findAll("button").find((button) => button.text() === "Confirm clear");
    await confirm!.trigger("click");
    await flushPromises();

    expect(api.putHealthRule).toHaveBeenLastCalledWith(expect.any(String), { webhookUrl: null });
  });

  it("moves focus into the editor and back to the trigger", async () => {
    const wrapper = mount(WebhooksSection, { attachTo: document.body });
    await flushPromises();

    const trigger = wrapper.findAll("button").find((button) => button.text() === "Set webhook")!;
    await trigger.trigger("click");
    await flushPromises();

    expect(trigger.attributes("aria-expanded")).toBe("true");
    const focused = document.activeElement as HTMLInputElement | null;
    expect(focused?.tagName).toBe("INPUT");
    expect(focused?.id).toContain("webhook-url-");

    await wrapper.find("input[type='url']").trigger("keydown", { key: "Escape" });
    await flushPromises();

    expect(wrapper.find("input[type='url']").exists()).toBe(false);
    expect(trigger.attributes("aria-expanded")).toBe("false");
    expect(document.activeElement?.id).toContain("webhook-trigger-");
    wrapper.unmount();
  });

  it("shows the load error without the empty state or a zero count", async () => {
    api.fetchHealthRules.mockRejectedValueOnce(new Error("boom"));
    const wrapper = mount(WebhooksSection);
    await flushPromises();

    expect(wrapper.text()).toContain("boom");
    expect(wrapper.text()).not.toContain("No health rules yet");
    expect(wrapper.text()).toContain("unavailable");
  });

  it("disables cancel and the input while a save is in flight", async () => {
    let resolveSave!: (value: HealthRule) => void;
    api.putHealthRule.mockReturnValueOnce(
      new Promise<HealthRule>((resolve) => {
        resolveSave = resolve;
      }),
    );
    const wrapper = mount(WebhooksSection);
    await flushPromises();

    await wrapper.findAll("button").find((button) => button.text() === "Set webhook")!.trigger("click");
    await wrapper.find("input[type='url']").setValue("https://example.test/hook");
    await wrapper.find("form").trigger("submit");
    await wrapper.vm.$nextTick();

    expect(wrapper.findAll("button").find((button) => button.text() === "Cancel")!.attributes("disabled")).toBeDefined();
    expect(wrapper.find("input[type='url']").attributes("disabled")).toBeDefined();

    resolveSave({ ...rule(1), hasWebhook: true });
    await flushPromises();
  });
});
