// @vitest-environment happy-dom
import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import Tip from "../src/components/Tip.vue";

describe("Tip tooltip affordance (IR-347)", () => {
  it("is keyboard-focusable and exposes its copy to assistive tech", () => {
    const w = mount(Tip, { props: { text: "Running requests are being served." } });
    const el = w.get(".tip");
    expect(el.attributes("tabindex")).toBe("0");
    expect(el.attributes("role")).toBeUndefined(); // no fake button with no activation
    const describedBy = el.attributes("aria-describedby");
    expect(describedBy).toBeTruthy();
    const copy = w.get(`[id="${describedBy}"]`);
    expect(copy.text()).toBe("Running requests are being served.");
    expect(copy.classes()).toContain("visually-hidden");
    w.unmount();
  });

  it("opens leftwards only when asked", () => {
    const w = mount(Tip, { props: { text: "detail", align: "end" } });
    expect(w.get(".tip").classes()).toContain("tip--end");
    w.unmount();
  });
});
