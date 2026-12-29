import { describe, expect, it, vi } from "vitest";
import {
  columnsForWidth,
  debounce,
  followWindowSeconds,
  frameSpanSeconds,
  jumpSpanSeconds,
  rangeCovers,
  initialLiveViewState,
  pauseAtViewport,
  resumeFollowing,
} from "./live-state";

describe("LiveViewState transitions", () => {
  it("starts following with no fixed range", () => {
    expect(initialLiveViewState()).toEqual({ following: true, t0: null, t1: null });
  });

  it("a viewport report pauses following and records the fixed range", () => {
    expect(pauseAtViewport(1.5, 2.5)).toEqual({ following: false, t0: 1.5, t1: 2.5 });
  });

  it("Follow resumes to the initial (following, no range) state", () => {
    expect(resumeFollowing()).toEqual(initialLiveViewState());
  });
});

describe("followWindowSeconds", () => {
  it("passes through a positive value", () => {
    expect(followWindowSeconds(0.02)).toBe(0.02);
  });

  it.each([0, -1, NaN, Infinity])("falls back to 1s for a non-positive or non-finite input %s", (v) => {
    expect(followWindowSeconds(v)).toBe(1);
  });
});

describe("columnsForWidth", () => {
  it("rounds a fractional pixel width", () => {
    expect(columnsForWidth(1599.6)).toBe(1600);
  });

  it("clamps to at least 1 column for a zero or negative width", () => {
    expect(columnsForWidth(0)).toBe(1);
    expect(columnsForWidth(-10)).toBe(1);
  });
});

describe("debounce", () => {
  it("delivers only the last argument after a burst of calls", () => {
    vi.useFakeTimers();
    try {
      const received: number[] = [];
      const d = debounce<number>(100, (v) => received.push(v));
      d.call(1);
      vi.advanceTimersByTime(50);
      d.call(2);
      vi.advanceTimersByTime(50);
      d.call(3);
      expect(received).toEqual([]); // nothing delivered yet — still within the debounce window
      vi.advanceTimersByTime(100);
      expect(received).toEqual([3]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("delivers nothing once cancelled", () => {
    vi.useFakeTimers();
    try {
      const received: number[] = [];
      const d = debounce<number>(100, (v) => received.push(v));
      d.call(1);
      d.cancel();
      vi.advanceTimersByTime(200);
      expect(received).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("delivers independently across separate quiet periods", () => {
    vi.useFakeTimers();
    try {
      const received: number[] = [];
      const d = debounce<number>(100, (v) => received.push(v));
      d.call(1);
      vi.advanceTimersByTime(100);
      expect(received).toEqual([1]);
      d.call(2);
      vi.advanceTimersByTime(100);
      expect(received).toEqual([1, 2]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("jumpSpanSeconds", () => {
  it("keeps the zoom of a paused view, up to the follow window", () => {
    expect(jumpSpanSeconds(pauseAtViewport(1, 1.001), 0.2)).toBeCloseTo(0.001);
    expect(jumpSpanSeconds(pauseAtViewport(0, 60), 0.2)).toBe(0.2);
    expect(jumpSpanSeconds(resumeFollowing(), 0.2)).toBe(0.2);
  });
});

describe("rangeCovers", () => {
  it("is true only when nothing sticks out", () => {
    const outer = { t0: 1, t1: 2 };
    expect(rangeCovers(outer, { t0: 1, t1: 2 })).toBe(true);
    expect(rangeCovers(outer, { t0: 1.2, t1: 1.3 })).toBe(true);
    expect(rangeCovers(outer, { t0: 0.9, t1: 1.3 })).toBe(false);
    expect(rangeCovers(outer, { t0: 1.2, t1: 2.1 })).toBe(false);
  });
});

describe("frameSpanSeconds", () => {
  it("zooms so that the frame is whole and readable, and otherwise leaves the zoom", () => {
    expect(frameSpanSeconds(0.001, 1)).toBeCloseTo(0.004);
    expect(frameSpanSeconds(0.001, 0.0001)).toBeCloseTo(0.00125);
    expect(frameSpanSeconds(0.001, 0.002)).toBe(0.002);
    expect(frameSpanSeconds(0, 0.2)).toBe(0.2);
  });
});
