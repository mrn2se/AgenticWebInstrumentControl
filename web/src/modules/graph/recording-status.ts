import type { RecListResult, RecordingSummary } from "../../proto/types";

/**
 * Formats a recording's toolbar status line (SPEC §5.5: "the toolbar shows
 * the retained span and the memory in use"; §11.3: "Status (connection,
 * recording span, memory) is compact text in the header, not a panel.")
 * Pure text formatting, fed by a periodic `rec.list` refresh and `rec.state`
 * events — this module has no opinion on how often that happens.
 */

/** Retained span in seconds: `(head_sample - first_sample) / rate_hz`. */
export function retainedSeconds(summary: RecordingSummary): number {
  if (summary.rate_hz <= 0) return 0;
  return (summary.head_sample - summary.first_sample) / summary.rate_hz;
}

/**
 * The recording's current head, in seconds since its start — the "now" edge
 * of a following view. Used to approximate the visible range for a
 * Snapshot taken while following (SPEC §5.5), since a follow view's exact
 * server-side window isn't otherwise known to the client between frames.
 */
export function headSeconds(summary: RecordingSummary): number {
  if (summary.rate_hz <= 0) return 0;
  return summary.head_sample / summary.rate_hz;
}

function formatSeconds(seconds: number): string {
  if (seconds < 1) return `${(seconds * 1000).toFixed(0)} ms`;
  if (seconds < 60) return `${seconds.toFixed(1)} s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds - minutes * 60;
  return `${minutes}m ${rest.toFixed(0)}s`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * One line: retained span, memory used against the recorder's budget
 * (`rec.list`'s `budget_mb`/`used_bytes`, SPEC §2.8.4), and the compression
 * ratio. Deliberately omits the plain recording state (`recording` /
 * `stopped`) — the toolbar's colored state badge already shows that right
 * next to this line, and repeating it read as "recording · recording · ...".
 * An error's own message has nowhere else to show, so it
 * still leads this line when there is one.
 */
export function formatRecordingStatus(summary: RecordingSummary, list: RecListResult): string {
  const span = formatSeconds(retainedSeconds(summary));
  const used = formatBytes(list.used_bytes);
  const budget = `${list.budget_mb} MB`;
  const detail = `${span} retained · ${used} / ${budget} · ${summary.ratio.toFixed(1)}x compression`;
  return summary.state === "error" && summary.msg ? `error — ${summary.msg} · ${detail}` : detail;
}

/** No recording yet (before the first `rec.start`/attach) — a distinct, honest message rather than blank text. */
export const NO_RECORDING_STATUS = "not recording";

/** The recording on screen is no longer on the server. The page cannot tell a delete by another client from a restart. */
export function goneRecordingStatus(rec: number): string {
  return `recording #${rec} is gone: deleted elsewhere, or the server restarted`;
}

/** Too soon after the first click to be a decision: a double-click must not delete. */
const MIN_CONFIRM_MS = 500;

/** What a click on a recording's Delete does, `armed` being the one clicked before (`atMs` on the same clock as `nowMs`). */
export function deleteClickAction(
  armed: { readonly rec: number; readonly atMs: number } | null,
  rec: number,
  nowMs: number,
): "arm" | "ignore" | "delete" {
  if (armed?.rec !== rec) return "arm";
  return nowMs - armed.atMs < MIN_CONFIRM_MS ? "ignore" : "delete";
}

/** One line about a recording the server keeps, e.g. `#3 · 12.3 s · 114.0 MB · stopped`. */
export function storedRecordingLine(summary: RecordingSummary): string {
  return [`#${summary.rec}`, formatSeconds(retainedSeconds(summary)), formatBytes(summary.bytes), summary.state].join(" · ");
}
