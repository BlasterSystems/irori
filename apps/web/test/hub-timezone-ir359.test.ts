import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchHubTimezone, putHubTimezone } from "../src/api";

/** IR-359: hub timezone API wrappers. */

afterEach(() => vi.unstubAllGlobals());

describe("hub timezone wrappers", () => {
  it("reads the timezone", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ timezone: "Europe/Lisbon" }), { status: 200 })));
    expect(await fetchHubTimezone()).toBe("Europe/Lisbon");
  });

  it("puts the timezone as JSON", async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ timezone: "UTC" }), { status: 200 }));
    vi.stubGlobal("fetch", f);
    await putHubTimezone("UTC");
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/v1/settings/timezone");
    expect(init.method).toBe("PUT");
    expect(JSON.parse(String(init.body))).toEqual({ timezone: "UTC" });
  });

  it("names an unknown zone when the hub answers 400", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 400 })));
    await expect(putHubTimezone("Mars/Olympus")).rejects.toThrow('"Mars/Olympus" is not a known IANA timezone');
  });
});
