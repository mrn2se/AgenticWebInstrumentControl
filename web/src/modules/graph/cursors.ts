/**
 * Two time cursors showing Δt and 1/Δt (SPECIFICATION.md §5, frontend
 * cursor requirement). Pure so the arithmetic — and its edge case, cursors
 * placed at the same instant — is testable without any renderer involved.
 */
import type { TimeRange } from "../../render/types";

export interface CursorPair {
  readonly a: number;
  readonly b: number;
}

export interface CursorReadout {
  readonly deltaSeconds: number;
  /** `null` when the cursors coincide — `1/0` is not a meaningful frequency. */
  readonly frequencyHz: number | null;
}

export function cursorReadout(cursors: CursorPair): CursorReadout {
  const deltaSeconds = Math.abs(cursors.b - cursors.a);
  return { deltaSeconds, frequencyHz: deltaSeconds > 0 ? 1 / deltaSeconds : null };
}

/** A cursor field's time; `null` when it is empty or no number. */
export function cursorTime(text: string): number | null {
  const t = text.trim() === "" ? NaN : Number(text);
  return Number.isFinite(t) ? t : null;
}

/** Where a cursor stands in `view`, in percent of its width; `null` outside it. */
export function cursorPosition(t: number | null, view: TimeRange | null): number | null {
  if (t === null || view === null || view.t1 <= view.t0 || t < view.t0 || t > view.t1) return null;
  return ((t - view.t0) / (view.t1 - view.t0)) * 100;
}
