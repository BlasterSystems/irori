// @vitest-environment happy-dom
import { flushPromises, shallowMount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import SettingsView from "../src/components/SettingsView.vue";

vi.mock("../src/live", async () => ({ live: (await import("./live-mock")).liveMock }));

/** IR-363/IR-364: page title, heading focus, and section mapping. */
describe("SettingsView", () => {
  beforeEach(() => {
    window.scrollTo = vi.fn();
    history.replaceState(null, "", "#/settings/hub");
  });

  it("sets the title and focuses the heading on navigation", async () => {
    const wrapper = shallowMount(SettingsView, { props: { section: "hub" }, attachTo: document.body });
    await flushPromises();

    expect(wrapper.get("h1").text()).toBe("Settings");
    expect(document.title).toBe("Settings · Irori");
    expect(document.activeElement).toBe(wrapper.get("h1").element);
    expect(wrapper.get("[aria-current='page']").text()).toContain("Hub access");
    expect(wrapper.html()).toContain("hub-access-section-stub");
    wrapper.unmount();
  });

  it("switches sections and canonicalizes the hash", async () => {
    const wrapper = shallowMount(SettingsView, { props: { section: "hub" }, attachTo: document.body });
    await flushPromises();

    await wrapper.setProps({ section: "costs" });
    await flushPromises();

    expect(wrapper.get("[aria-current='page']").text()).toContain("Costs");
    expect(wrapper.html()).toContain("costs-section-stub");
    expect(location.hash).toBe("#/settings/costs");
    expect(document.activeElement).toBe(wrapper.get("h1").element);
    wrapper.unmount();
  });

  it("resets the title when the page unmounts", async () => {
    const wrapper = shallowMount(SettingsView, { props: { section: "hub" }, attachTo: document.body });
    await flushPromises();
    wrapper.unmount();
    expect(document.title).toBe("Irori");
  });
});
