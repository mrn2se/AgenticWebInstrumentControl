import { describe, expect, it } from "vitest";
import { captureLimits, coverage, detailExhausted, roughSpan, type CoverageInput } from "./view-coverage";

function input(over: Partial<CoverageInput>): CoverageInput {
  return {
    view: { t0: 1, t1: 2 },
    loaded: { t0: 1, t1: 2 },
    limits: { t0: 0, t1: 5 },
    following: false,
    growing: false,
    dropped: false,
    ...over,
  };
}

describe("coverage", () => {
  it("says how much more there is on either side", () => {
    expect(coverage(input({}))).toEqual({ missing: [], outside: [], before: "‹ 1 s more", after: "3 s more ›" });
  });

  it("says when the view reaches the first or the last of the data", () => {
    const all = coverage(input({ view: { t0: 0, t1: 5 }, loaded: { t0: 0, t1: 5 } }));
    expect([all.before, all.after]).toEqual(["start", "end"]);
    const running = coverage(input({ view: { t0: 0, t1: 5 }, loaded: { t0: 0, t1: 5 }, growing: true, dropped: true }));
    expect([running.before, running.after]).toEqual(["older data dropped", "now"]);
  });

  it("finds what a zoom out has not loaded yet, on both sides", () => {
    const c = coverage(input({ view: { t0: 0, t1: 4 } }));
    expect(c.missing).toEqual([{ t0: 0, t1: 1 }, { t0: 2, t1: 4 }]);
    expect(c.outside).toEqual([]);
  });

  it("counts all of it as missing after a jump to somewhere else, or before the first data", () => {
    expect(coverage(input({ view: { t0: 3, t1: 4 } })).missing).toEqual([{ t0: 3, t1: 4 }]);
    expect(coverage(input({ loaded: null })).missing).toEqual([{ t0: 1, t1: 2 }]);
  });

  it("tells time that was never recorded from data still to load", () => {
    const c = coverage(input({ view: { t0: 4, t1: 6 }, loaded: { t0: 4, t1: 5 } }));
    expect(c.missing).toEqual([]);
    expect(c.outside).toEqual([{ t0: 5, t1: 6 }]);
    expect(c.after).toBe("end");
  });

  it("does not call dropped data that is still drawn empty", () => {
    expect(coverage(input({ limits: { t0: 1.5, t1: 5 } })).outside).toEqual([]);
  });

  it("ignores rounding at the edges of a frame", () => {
    expect(coverage(input({ loaded: { t0: 1.002, t1: 1.998 } })).missing).toEqual([]);
  });

  it("has no right edge while following, and says nothing without a view", () => {
    expect(coverage(input({ following: true })).after).toBeNull();
    expect(coverage(input({ view: null })).before).toBeNull();
  });
});

describe("roughSpan", () => {
  it("keeps two digits", () => {
    expect(roughSpan(1.234)).toBe("1.2 s");
    expect(roughSpan(0.3456)).toBe("350 ms");
    expect(roughSpan(127)).toBe("130 s");
  });
});

describe("captureLimits", () => {
  const received = { t0: 0, t1: 0.05 };
  it("counts what a running capture still has to deliver as missing, not as the end", () => {
    const limits = captureLimits(received, 0.2, true);
    expect(limits).toEqual({ t0: 0, t1: 0.2 });
    const c = coverage(input({ view: { t0: 0, t1: 0.2 }, loaded: received, limits, growing: true }));
    expect(c.missing).toEqual([{ t0: 0.05, t1: 0.2 }]);
    expect(c.outside).toEqual([]);
    expect(coverage(input({ view: received, loaded: received, limits, growing: true })).after).toBe("150 ms more ›");
  });
  it("is what arrived once the capture is over, however short it fell", () => {
    expect(captureLimits(received, 0.2, false)).toEqual(received);
    expect(captureLimits(null, 0.2, true)).toBeNull();
  });
});

describe("detailExhausted", () => {
  const spans = [{ t0: 0.1, t1: 0.2, bucketSeconds: 1e-4 }];
  it("only speaks up when a summary is visibly wide and in view", () => {
    expect(detailExhausted({ t0: 0, t1: 0.2 }, spans, 1000)).toBe(false);
    expect(detailExhausted({ t0: 0.1, t1: 0.11 }, spans, 1000)).toBe(true);
    expect(detailExhausted({ t0: 0.05, t1: 0.06 }, spans, 1000)).toBe(false);
  });
});
