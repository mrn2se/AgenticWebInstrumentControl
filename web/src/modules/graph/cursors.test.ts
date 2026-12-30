import { describe, expect, it } from "vitest";
import { cursorPosition, cursorReadout, cursorTime } from "./cursors";

describe("cursorReadout", () => {
  it("computes the absolute time delta regardless of cursor order", () => {
    expect(cursorReadout({ a: 1, b: 1.5 }).deltaSeconds).toBeCloseTo(0.5);
    expect(cursorReadout({ a: 1.5, b: 1 }).deltaSeconds).toBeCloseTo(0.5);
  });

  it("computes 1/deltaT as the implied frequency", () => {
    expect(cursorReadout({ a: 0, b: 0.001 }).frequencyHz).toBeCloseTo(1000);
  });

  it("reports null frequency, not Infinity, when both cursors coincide", () => {
    const readout = cursorReadout({ a: 2, b: 2 });
    expect(readout.deltaSeconds).toBe(0);
    expect(readout.frequencyHz).toBeNull();
  });
});

describe("cursorTime", () => {
  it("tells an empty field from zero", () => {
    expect(cursorTime("")).toBeNull();
    expect(cursorTime("  ")).toBeNull();
    expect(cursorTime("0")).toBe(0);
    expect(cursorTime("0.0015")).toBe(0.0015);
    expect(cursorTime("abc")).toBeNull();
  });
});

describe("cursorPosition", () => {
  const view = { t0: 1, t1: 3 };

  it("places a cursor in percent of the view", () => {
    expect(cursorPosition(1, view)).toBe(0);
    expect(cursorPosition(1.5, view)).toBe(25);
    expect(cursorPosition(3, view)).toBe(100);
  });

  it("shows none outside the view, unset, or without a view", () => {
    expect(cursorPosition(0.9, view)).toBeNull();
    expect(cursorPosition(3.1, view)).toBeNull();
    expect(cursorPosition(null, view)).toBeNull();
    expect(cursorPosition(1, null)).toBeNull();
    expect(cursorPosition(1, { t0: 1, t1: 1 })).toBeNull();
  });
});
