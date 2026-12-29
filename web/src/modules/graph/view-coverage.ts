import { formatSiDuration } from "../../format";
import type { TimeRange } from "../../render/types";

/**
 * What the plot shows and what it does not, so that an empty or coarse
 * stretch explains itself: data still on its way, time that was never
 * recorded, or more to see beyond the edge. Pure, like `live-state.ts`; the
 * drawing is `coverage-overlay.ts`.
 */
export interface CoverageInput {
  /** The range on screen; `null` while there is none. */
  readonly view: TimeRange | null;
  /** What the traces on the plot cover. */
  readonly loaded: TimeRange | null;
  /** All the data there is: the recording's retained span, or the capture. */
  readonly limits: TimeRange | null;
  /** The view follows the newest data: its right edge is now, not an end. */
  readonly following: boolean;
  /** The data is still growing. */
  readonly growing: boolean;
  /** Older data has been dropped to stay within the memory budget. */
  readonly dropped: boolean;
}

export interface Coverage {
  /** Stretches of the view whose data exists but is not on the plot. */
  readonly missing: readonly TimeRange[];
  /** Stretches of the view where nothing was recorded. */
  readonly outside: readonly TimeRange[];
  readonly before: string | null;
  readonly after: string | null;
}

/** Differences below this share of the view are rounding, not missing data. */
const TOLERANCE = 0.005;

const NOTHING: Coverage = { missing: [], outside: [], before: null, after: null };

/** `1.2 s`, `340 ms`: two digits, as the label moves while the recording runs. */
export function roughSpan(seconds: number): string {
  const [value, unit] = formatSiDuration(Number(seconds.toPrecision(2))).split(" ");
  return `${Number(value)} ${unit}`;
}

export function coverage(input: CoverageInput): Coverage {
  const { view, loaded, limits } = input;
  if (!view || !limits || !(view.t1 > view.t0)) return NOTHING;
  const slack = (view.t1 - view.t0) * TOLERANCE;
  const wide = (r: TimeRange): boolean => r.t1 - r.t0 > slack;

  const inside = { t0: Math.max(view.t0, limits.t0), t1: Math.min(view.t1, limits.t1) };
  let missing: TimeRange[] = [];
  if (wide(inside)) {
    const on = loaded ? { t0: Math.max(inside.t0, loaded.t0), t1: Math.min(inside.t1, loaded.t1) } : null;
    missing = on && on.t1 > on.t0 ? [{ t0: inside.t0, t1: on.t0 }, { t0: on.t1, t1: inside.t1 }].filter(wide) : [inside];
  }
  // Dropped data still on the plot is drawn, so it is not "nothing here".
  const from = loaded ? Math.min(limits.t0, loaded.t0) : limits.t0;
  const to = loaded ? Math.max(limits.t1, loaded.t1) : limits.t1;
  const outside = input.following
    ? []
    : [{ t0: view.t0, t1: Math.min(view.t1, from) }, { t0: Math.max(view.t0, to), t1: view.t1 }].filter(wide);

  const earlier = view.t0 - limits.t0;
  const later = limits.t1 - view.t1;
  return {
    missing,
    outside,
    before: earlier > slack ? `‹ ${roughSpan(earlier)} more` : input.dropped ? "older data dropped" : "start",
    after: input.following ? null : later > slack ? `${roughSpan(later)} more ›` : input.growing ? "now" : "end",
  };
}

/**
 * All the data a Single capture has or, while it runs, will have: what is
 * still to come counts as loading, not as the end.
 */
export function captureLimits(received: TimeRange | null, expectedSeconds: number, running: boolean): TimeRange | null {
  if (!received || !running) return received;
  return { t0: received.t0, t1: Math.max(received.t1, received.t0 + expectedSeconds) };
}

/** A stretch of a capture that arrived as summaries, `bucketSeconds` each. */
export interface CoarseSpan extends TimeRange {
  readonly bucketSeconds: number;
}

/** A summary drawn wider than this many pixels is visibly a block, not a signal. */
const COARSE_PX = 3;

/** Whether the view is zoomed in past the detail that a stretch of it has. */
export function detailExhausted(view: TimeRange | null, spans: readonly CoarseSpan[], widthPx: number): boolean {
  if (!view || !(view.t1 > view.t0)) return false;
  const pxPerSecond = widthPx / (view.t1 - view.t0);
  return spans.some((s) => s.t1 > view.t0 && s.t0 < view.t1 && s.bucketSeconds * pxPerSecond > COARSE_PX);
}
