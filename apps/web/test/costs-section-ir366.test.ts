// @vitest-environment happy-dom
import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  fetchEnergyCost: vi.fn(),
  fetchTokenCost: vi.fn(),
  putEnergyCost: vi.fn(),
  putTokenCost: vi.fn(),
}));

vi.mock("../src/api", () => api);

import CostsSection from "../src/components/settings/CostsSection.vue";

/** IR-366: one currency per cost section; saves never cross-write. */
describe("CostsSection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.fetchEnergyCost.mockResolvedValue({ pricePerKwh: 0.2, currency: "EUR" });
    api.fetchTokenCost.mockResolvedValue({ input: 1, cached: 0.5, output: 2, currency: "USD" });
    api.putEnergyCost.mockImplementation(async (value: unknown) => value);
    api.putTokenCost.mockImplementation(async (value: unknown) => value);
  });

  it("loads each section's currency independently", async () => {
    const wrapper = mount(CostsSection);
    await flushPromises();

    const selects = wrapper.findAll("select");
    expect((selects[0]!.element as HTMLSelectElement).value).toBe("EUR");
    expect((selects[1]!.element as HTMLSelectElement).value).toBe("USD");
  });

  it("saves the energy currency without touching the token currency", async () => {
    const wrapper = mount(CostsSection);
    await flushPromises();

    const selects = wrapper.findAll("select");
    await selects[0]!.setValue("GBP");

    const save = wrapper.findAll("button").find((button) => button.text() === "Save cost");
    expect(save).toBeDefined();
    await save!.trigger("click");
    await flushPromises();

    expect(api.putEnergyCost).toHaveBeenCalledWith({ pricePerKwh: 0.2, currency: "GBP" });
    expect(api.putTokenCost).not.toHaveBeenCalled();
    // The token form keeps its own currency.
    expect((wrapper.findAll("select")[1]!.element as HTMLSelectElement).value).toBe("USD");
  });

  it("saves the token currency without touching the energy currency", async () => {
    const wrapper = mount(CostsSection);
    await flushPromises();

    const selects = wrapper.findAll("select");
    await selects[1]!.setValue("EUR");

    const save = wrapper.findAll("button").find((button) => button.text() === "Save prices");
    expect(save).toBeDefined();
    await save!.trigger("click");
    await flushPromises();

    expect(api.putTokenCost).toHaveBeenCalledWith({ input: 1, cached: 0.5, output: 2, currency: "EUR" });
    expect(api.putEnergyCost).not.toHaveBeenCalled();
    expect((wrapper.findAll("select")[0]!.element as HTMLSelectElement).value).toBe("EUR");
  });

  it("disables a save while its inputs are invalid", async () => {
    const wrapper = mount(CostsSection);
    await flushPromises();

    await wrapper.get("#energy-price").setValue("");
    const save = wrapper.findAll("button").find((button) => button.text() === "Save cost");
    expect(save!.attributes("disabled")).toBeDefined();
  });

  it("rejects a negative token price and accepts zero", async () => {
    const wrapper = mount(CostsSection);
    await flushPromises();

    const save = () => wrapper.findAll("button").find((button) => button.text() === "Save prices");
    await wrapper.get("#token-input").setValue("-0.5");
    expect(save()!.attributes("disabled")).toBeDefined();

    await wrapper.get("#token-input").setValue("0");
    expect(save()!.attributes("disabled")).toBeUndefined();
  });

  it("keeps the token save disabled while any price is blank", async () => {
    const wrapper = mount(CostsSection);
    await flushPromises();

    const save = () => wrapper.findAll("button").find((button) => button.text() === "Save prices");
    await wrapper.get("#token-input").setValue("");
    await wrapper.get("#token-cached").setValue("");
    await wrapper.get("#token-output").setValue("");
    expect(save()!.attributes("disabled")).toBeDefined();

    await wrapper.get("#token-input").setValue("1");
    await wrapper.get("#token-cached").setValue("0.5");
    await wrapper.get("#token-output").setValue("2");
    expect(save()!.attributes("disabled")).toBeUndefined();

    await wrapper.get("#token-cached").setValue("");
    expect(save()!.attributes("disabled")).toBeDefined();
  });
});
