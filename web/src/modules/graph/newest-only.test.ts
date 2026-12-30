import { describe, expect, it } from "vitest";
import { NewestOnly } from "./newest-only";

describe("NewestOnly", () => {
  it("lets one through and, of those that come meanwhile, only the last", async () => {
    const gate = new NewestOnly();
    expect(await gate.enter()).toBe(true);
    const second = gate.enter();
    const third = gate.enter();
    expect(await second).toBe(false);
    expect(gate.hasWaiting).toBe(true);
    gate.leave();
    expect(await third).toBe(true);
    expect(gate.hasWaiting).toBe(false);
  });

  it("is free again once nobody waits", async () => {
    const gate = new NewestOnly();
    await gate.enter();
    gate.leave();
    expect(await gate.enter()).toBe(true);
  });
});
