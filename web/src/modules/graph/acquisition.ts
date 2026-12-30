import type { AcqState } from "../../proto/types";

/**
 * Local view of one acquisition stream's lifecycle. SPECIFICATION.md §11:
 * "the server is authoritative and the client never maintains a parallel
 * truth" — so this never guesses `state` from a request having been sent;
 * `state` only ever changes in response to a real `acq.state` event
 * (`applyAcqStateEvent`). Calling `acq.start` does let the module learn
 * *which* stream id to start listening for (`applyStreamStarted`), which is
 * bookkeeping about what to watch, not a claim about what the device is
 * doing.
 */
export interface AcquisitionUiState {
  readonly streamId: number | null;
  readonly captureHandle: string | null;
  /** `"idle"` until the server's first `acq.state` event for this stream arrives. */
  readonly state: AcqState | "idle";
  readonly message: string | null;
  /**
   * The newest event of a stream not tracked (yet). The server sends events
   * and answers side by side, so a stream's `running` can arrive before the
   * `acq.start` answer that names it; dropped, the whole capture looked idle,
   * with Stop disabled.
   */
  readonly early: AcqStateEvent | null;
}

interface AcqStateEvent {
  readonly stream: number;
  readonly state: AcqState;
  readonly msg?: string | null;
}

export function initialAcquisitionState(): AcquisitionUiState {
  return { streamId: null, captureHandle: null, state: "idle", message: null, early: null };
}

/** Before `acq.start` goes out: what came earlier is not about the new stream, even under its id (ids restart with the server). */
export function applyStarting(state: AcquisitionUiState): AcquisitionUiState {
  return { ...state, early: null };
}

/** Records the stream id and capture handle an `acq.start` response named — not an assumed running state, but any the server has already reported for it. */
export function applyStreamStarted(
  state: AcquisitionUiState,
  started: { readonly stream: number; readonly capture: string },
): AcquisitionUiState {
  const tracked = { ...state, streamId: started.stream, captureHandle: started.capture, state: "idle", message: null, early: null } as const;
  return state.early ? applyAcqStateEvent(tracked, state.early) : tracked;
}

/** Applies a server-pushed `acq.state` event (SPEC §3.1) — the only source of truth for `state`. */
export function applyAcqStateEvent(
  state: AcquisitionUiState,
  event: AcqStateEvent,
): AcquisitionUiState {
  if (event.stream !== state.streamId) return { ...state, early: event }; // not this panel's stream, or not known to be yet
  return { ...state, state: event.state, message: event.msg ?? null };
}

/** Forgets the stream (e.g. after `acq.stop` resolves, or the device disconnects). */
export function applyStopped(state: AcquisitionUiState): AcquisitionUiState {
  return { ...state, streamId: null, captureHandle: null, state: "idle" };
}

/**
 * The capture once there is something to measure: the server files it when
 * the stream ends, just before it says so - also after an error, with the
 * samples that did arrive.
 */
export function finishedCapture(state: AcquisitionUiState): string | null {
  return state.state === "stopped" || state.state === "error" ? state.captureHandle : null;
}

export function canStart(state: AcquisitionUiState): boolean {
  return state.state === "idle" || state.state === "stopped" || state.state === "error";
}

export function canStop(state: AcquisitionUiState): boolean {
  return state.state === "armed" || state.state === "running";
}
