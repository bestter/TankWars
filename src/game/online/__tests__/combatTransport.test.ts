import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });

describe("combat transport sizes", () => {
  it("measures UTF-8 bytes with one encoder shared by every check", async () => {
    const Native = TextEncoder;
    const construct = vi.fn();
    vi.stubGlobal("TextEncoder", class extends Native {
      constructor() { super(); construct(); }
    });
    vi.resetModules();
    const { encodedCombatBytes, utf8Bytes } = await import("../combatTransport");
    expect(utf8Bytes("é🚀")).toBe(6);
    expect(utf8Bytes("")).toBe(0);
    expect(encodedCombatBytes({ name: "é" })).toBe(13);
    expect(construct).toHaveBeenCalledOnce();
  });
});
