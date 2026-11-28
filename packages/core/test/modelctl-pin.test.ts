import { describe, expect, it } from "vitest";
import { configUpdateMsgSchema, modelctlPinPutSchema, modelctlPinResponseSchema, MODELCTL_PUSH_RSYNCD, networkSettingsPatchSchema, NETWORK_SETTINGS_DEFAULTS, pushTransportFor } from "../src/index.js";

describe("modelctl pin schemas (IR-105)", () => {
  it("accepts a valid semver pin and rejects anything else", () => {
    expect(modelctlPinPutSchema.parse({ pin: "0.23.0" })).toEqual({ pin: "0.23.0" });
    for (const bad of ["0.23", "v0.23.0", "0.23.0-rc1", "", "latest"]) {
      expect(modelctlPinPutSchema.safeParse({ pin: bad }).success).toBe(false);
    }
    expect(modelctlPinResponseSchema.parse({ pin: null })).toEqual({ pin: null });
  });

  it("keeps modelctlPin in config-update (string, null, absent)", () => {
    const base = { type: "config-update", cadenceMs: 2000 };
    expect(configUpdateMsgSchema.parse({ ...base, modelctlPin: "0.23.0" }).modelctlPin).toBe("0.23.0");
    expect(configUpdateMsgSchema.parse({ ...base, modelctlPin: null }).modelctlPin).toBeNull();
    expect(configUpdateMsgSchema.parse(base).modelctlPin).toBeUndefined();
    expect(() => configUpdateMsgSchema.parse({ ...base, modelctlPin: "latest" })).toThrow();
  });
});

describe("push data transport gate (IRI-181)", () => {
  it("is ssh unless switched on and the source modelctl is known to support it", () => {
    expect(MODELCTL_PUSH_RSYNCD).toBe("0.26.0");
    expect(NETWORK_SETTINGS_DEFAULTS.pushTransport).toBe("ssh");
    expect(pushTransportFor("rsyncd", "0.26.0")).toBe("rsyncd");
    expect(pushTransportFor("rsyncd", "0.27.3")).toBe("rsyncd");
    expect(pushTransportFor("rsyncd", "0.25.9")).toBe("ssh");
    expect(pushTransportFor("rsyncd", null)).toBe("ssh");
    expect(pushTransportFor("rsyncd", "0.26.0-dev")).toBe("ssh");
    expect(pushTransportFor("ssh", "9.9.9")).toBe("ssh");
    expect(networkSettingsPatchSchema.safeParse({ pushTransport: "rsyncd" }).success).toBe(true);
    expect(networkSettingsPatchSchema.safeParse({ pushTransport: "scp" }).success).toBe(false);
  });
});
