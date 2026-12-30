import { PLOTLY_MARGIN } from "../../render/plotly-mapping";
import { CoverageOverlay } from "./coverage-overlay";
import { captureLimits, coverage, detailExhausted, type CoarseSpan } from "./view-coverage";
import { AwicModule } from "../../shell/module";
import { registerModule } from "../../shell/registry";
import { Popover } from "../../shell/popover";
import type {
  AcqConfig,
  ChannelCalibration,
  ChannelRole,
  DecodedAnnotation,
  DecoderInfo,
  DeviceInfo,
  RecChannel,
  RecListResult,
  RecordingSummary,
  Slope,
} from "../../proto/types";
import {
  createRenderer,
  DEFAULT_RENDERER_ID,
  listRenderers,
  RendererNotImplementedError,
  RendererUnavailableError,
  type RendererId,
  type WaveformRenderer,
} from "../../render/index";
import type { AnnotationLane, TimeRange, TriggerMarker } from "../../render/types";
import { readThemeColors } from "../../render/plotly-theme";
import { type ChannelControl, type DeviceControlSchema, buildControlSchema, controlsFingerprint, isAnalogControl, isDigitalControl } from "./capabilities";
import { chooseSelection } from "./device-selection";
import { buildAcqConfig, defaultCaptureMs, defaultTriggerLevel, samplesForCapture, triggerSampleIndex, type TriggerFormState } from "./acq-config";
import {
  type AcquisitionUiState,
  applyAcqStateEvent,
  finishedCapture,
  applyStopped,
  applyStarting,
  applyStreamStarted,
  initialAcquisitionState,
} from "./acquisition";
import {
  activityLine,
  deviceActivity,
  stopTarget,
  type DeviceActivity,
  type StartPhase,
} from "./device-activity";
import { collisionNote, deviceDisplayLabel } from "./device-label";
import { buildLayout, controlFromRecChannel, type AnalogChannelSettings } from "./panel-layout";
import { coarseSpan, FrameSpanPlacer, frameToTraces, type PlacedFrame, streamRedrawDelayMs, TraceAccumulator, type TraceContext } from "./traces";
import { identityCalibration } from "./scale";
import { CursorOverlay } from "./cursor-overlay";
import { cursorReadout, cursorTime } from "./cursors";
import { formatSampleRate, formatSiDuration, formatSiFrequency } from "../../format";
import {
  addMeasurementStatus,
  captureHeader,
  snapshotSampleCount,
  requestMeasurement,
  measurementBlocks,
  measurementRows,
  ANALOG_MEASUREMENT_KINDS,
  DIGITAL_MEASUREMENT_KINDS,
  type CaptureInfo,
  type MeasurementStatus,
} from "./measurements";
import { NewestOnly } from "./newest-only";
import { pickRecordingToAttach, recordingIsGone, startedItsOwnRecording } from "./live-attach";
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
  type Debouncer,
  type LiveViewState,
} from "./live-state";
import { analogExtremes, viewFrameToTraces, tracesTimeBounds } from "./view-traces";
import { deleteClickAction, formatBytes, formatRecordingStatus, headSeconds, goneRecordingStatus, NO_RECORDING_STATUS, storedRecordingLine } from "./recording-status";
import {
  formatMatchTimestamp,
  formatWaitOutcome,
  patternExamples,
  searchOutcomeFromError,
  searchOutcomeFromResult,
  searchResultSummary,
  waitOutcomeFromError,
  waitOutcomeFromResult,
  type SearchOutcome,
} from "./search-ui";
import {
  type DecodeRate,
  decodeRateOf,
  looksLikeSwappedI2c,
  MID_FRAME_HINT,
  splitMidFrameWarning,
  summarizeDecode,
  summaryLine,
  SWAPPED_I2C_HINT,
  unitsToHexDump,
  unitsToText,
} from "./decode-summary";
import {
  AUTO_RATE,
  autoRateOptionId,
  buildDecodeConfig,
  offeredBindings,
  decodeStatusLine,
  initialOptionInputs,
  type RawOptionValue,
} from "../decoder-form";
import { annotationLaneFor, type DecodedFrameRow, decodedFrameRows, formatDecodedFrameTimestamp } from "./decoded-frames";
import { SEGMENT_TRACK, segmentClass, setSegment } from "../../shell/controls";
import { imageUnavailableReason, imageViewUrl, isSingleChannel, type ImageKind } from "./image-view";

/** For a decode or a snapshot: a long range takes seconds, more on a Raspberry Pi, and others may be ahead in the queue. */
const LONG_REQUEST_MS = 60_000;

const TAG = "awic-module-graph";

// A colorless base plus exactly one color/emphasis variant per element (see
// `modules/terminal/index.ts`'s comment on the same pattern) — Tailwind's
// compiled rule order, not class-attribute order, decides when two classes
// on one element set the same property.
const BUTTON_BASE = "rounded-md border px-2.5 py-1 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-60";
const BUTTON_NEUTRAL = "border-awic-border bg-awic-bg-raised hover:bg-awic-bg";
const BUTTON_PRIMARY = "border-awic-accent bg-awic-accent text-awic-accent-fg hover:bg-awic-accent";
const SELECT = "rounded border border-awic-border bg-awic-bg px-1.5 py-0.5 text-sm text-awic-fg";
const NUMBER_INPUT = "w-24 rounded border border-awic-border bg-awic-bg px-1.5 py-0.5 text-sm text-awic-fg";
const LABEL = "flex items-center gap-1.5 text-sm text-awic-fg-muted";
const HINT = "text-xs text-awic-fg-muted";
/** Long enough to see the rhythm of a bus or a UART line, not just one burst of it. */
const DEFAULT_FOLLOW_WINDOW_S = 0.2;
const TRIGGER_LEVEL_HINT =
  " Until you set a level it is halfway up the signal last captured, or a usual logic level when there was none; empty the field to go back to that.";
/** How long a clicked Delete waits for its second click. */
const DELETE_CONFIRM_MS = 4000;

/** One row of the recordings list, changed in place by `renderStoredRecordings`. */
interface StoredRecordingRow {
  readonly el: HTMLElement;
  readonly line: HTMLElement;
  readonly device: HTMLElement;
  readonly shown: HTMLElement;
  readonly button: HTMLButtonElement;
}

/** Sets a text only when it changed: the list is drawn every second. */
function setText(el: HTMLElement, text: string): void {
  if (el.textContent !== text) el.textContent = text;
}
const POPOVER_PANEL =
  "absolute left-0 top-full z-10 mt-1 flex min-w-[16rem] flex-col gap-2 rounded-lg border border-awic-border bg-awic-bg-raised p-3 shadow-lg";
const POPOVER_ROW = "flex flex-wrap items-center gap-2 text-sm";
const SIDE_SECTION_TITLE = "mb-1.5 text-sm font-semibold";
/** Below this window width the side panel is a drawer over the plot; the `max-[900px]:` classes on it say the same. */
const SIDE_PANEL_DRAWER_PX = 900;
/** How long Live frames from the view just left are skipped before they are drawn again (see the view-frame handler). */
const LIVE_VIEW_CHANGE_GRACE_MS = 2000;

const ACQ_STATUS_CLASS: Record<string, string> = {
  running: "text-awic-ok",
  recording: "text-awic-ok",
  armed: "text-awic-accent",
  error: "text-awic-danger",
};

interface ChannelUiState {
  readonly control: ChannelControl;
  enabled: boolean;
  rangeV: number;
  offsetV: number;
}

type GraphMode = "single" | "live";

/**
 * The graph module (SPECIFICATION.md §5, §11.3, §5.5): a compact one-row
 * toolbar with popovers for settings (M15's layout rework — see
 * `shell/popover.ts`), a collapsible side panel for measurements and
 * pattern search, and two acquisition modes: **Single** (`acq.*`, the
 * capture store — unchanged from before M15) and **Live** (`rec.*`, a
 * follow view of a server-owned recording, §5.5). Device identity and
 * acquisition/recording state are read from the shared store/socket and the
 * server's own responses only — this module keeps no parallel truth about
 * what the server is doing (§11).
 */
class GraphModule extends AwicModule {
  // Assigned in `onInit()`, not the constructor — see `shell/module.ts`.
  private plotEl!: HTMLElement;
  private sidePanelEl!: HTMLElement;
  private panelToggleEl!: HTMLButtonElement;
  private deviceSelectEl!: HTMLSelectElement;
  private deviceNoteEl!: HTMLElement;
  private modeSingleEl!: HTMLButtonElement;
  private modeLiveEl!: HTMLButtonElement;
  private startButtonEl!: HTMLButtonElement;
  private stopButtonEl!: HTMLButtonElement;
  private followButtonEl!: HTMLButtonElement;
  private snapshotButtonEl!: HTMLButtonElement;
  private analyzeButtonEl!: HTMLButtonElement;
  private analyzePanelEl!: HTMLElement;
  private analyzeChannelRowEl!: HTMLElement;
  private analyzePopover: Popover | null = null;
  private imageChannelEl!: HTMLSelectElement;
  private acqStatusEl!: HTMLElement;
  private recStatusEl!: HTMLElement;
  private gapBannerEl!: HTMLElement;
  private plotHintEl!: HTMLElement;
  private coverageOverlay!: CoverageOverlay;
  private cursorOverlay!: CursorOverlay;
  /** The range on screen, as last shown in View start/end; `null` on a freshly mounted plot. */
  private viewRange: TimeRange | null = null;
  /** What the Live traces on the plot cover. */
  private liveLoaded: TimeRange | null = null;
  /** The recording's retained span. */
  private liveLimits: TimeRange | null = null;
  /** The Live view changed and its data has not arrived; `liveViewAsked` once the server knows. */
  private liveViewPending = false;
  private liveViewAsked = false;
  /** Fixed ranges asked for and not answered yet. Each gets one frame, in order, so the last one out is the current view's. */
  private fixedFramesDue = 0;
  /** What of the Single capture is drawn, and the parts of it that arrived as summaries. */
  private streamBounds: TimeRange | null = null;
  private streamCoarse: CoarseSpan[] = [];

  private channelsPopoverBtn!: HTMLButtonElement;
  private channelsPopoverPanel!: HTMLElement;
  private triggerPopoverBtn!: HTMLButtonElement;
  private triggerPopoverPanel!: HTMLElement;
  private acqPopoverBtn!: HTMLButtonElement;
  private acqPopoverPanel!: HTMLElement;
  private displayPopoverBtn!: HTMLButtonElement;
  private displayPopoverPanel!: HTMLElement;
  private popovers: Popover[] = [];
  private triggerPopover: Popover | null = null;

  private channelsEl!: HTMLElement;
  private rateSelectEl!: HTMLSelectElement;
  private captureRowEl!: HTMLElement;
  private captureMsEl!: HTMLInputElement;
  private captureSamplesEl!: HTMLElement;
  private liveWindowRowEl!: HTMLElement;
  private liveWindowInputEl!: HTMLInputElement;
  private triggerEnabledEl!: HTMLInputElement;
  private triggerChannelEl!: HTMLSelectElement;
  private triggerSlopeEl!: HTMLSelectElement;
  private triggerLevelEl!: HTMLInputElement;
  private triggerLevelLabelEl!: HTMLElement;
  private triggerHintEl!: HTMLElement;
  private rendererSelectEl!: HTMLSelectElement;
  private rendererNoticeEl!: HTMLElement;
  private cursorAEl!: HTMLInputElement;
  private cursorBEl!: HTMLInputElement;
  private cursorReadoutEl!: HTMLElement;
  private viewStartEl!: HTMLInputElement;
  private viewEndEl!: HTMLInputElement;

  private measurementsEl!: HTMLElement;
  private snapshotSectionEl!: HTMLElement;
  private snapshotStatusEl!: HTMLElement;
  private snapshotChannelsEl!: HTMLElement;
  private searchSectionEl!: HTMLElement;
  private searchPatternEl!: HTMLInputElement;
  private searchExamplesEl!: HTMLElement;
  private storedSectionEl!: HTMLElement;
  private storedMemoryEl!: HTMLElement;
  private storedRecordingsEl!: HTMLElement;
  private storedTitleEl!: HTMLElement;
  private storedStatusEl!: HTMLElement;
  private searchButtonEl!: HTMLButtonElement;
  private searchErrorEl!: HTMLElement;
  private searchResultsEl!: HTMLElement;
  private waitTimeoutEl!: HTMLInputElement;
  private waitButtonEl!: HTMLButtonElement;
  private waitStatusEl!: HTMLElement;

  private decodeDecoderEl!: HTMLSelectElement;
  private decodeRolesEl!: HTMLElement;
  private decodeOptionsEl!: HTMLElement;
  private decodeApplyEl!: HTMLButtonElement;
  private decodeErrorEl!: HTMLElement;
  private decodeFramesEl!: HTMLElement;

  private unsubscribers: Array<() => void> = [];
  /** Whether the side panel is wanted on a wide window: the Panel button's last choice there. */
  private sidePanelOpenWide = true;
  private narrowLayout: MediaQueryList | null = null;
  private plotResizeObserver: ResizeObserver | null = null;

  private devices: readonly DeviceInfo[] = [];
  /**
   * The selected device as last seen on the bus. While it is gone (port
   * power cut, unplugged, re-flashing) it stays selected under a "not
   * connected" entry instead of the picker jumping to another instrument,
   * which silently pointed the next Start at the wrong device and rebuilt the
   * controls, losing the rate and ranges (2026-10-09, scope power-cycled
   * under Live).
   */
  private selectedDeviceInfo: DeviceInfo | null = null;
  private selectedDeviceId: string | null = null;
  private schema: DeviceControlSchema = { channels: [], sampleRatesHz: [] };
  private channelState: ChannelUiState[] = [];
  private mode: GraphMode = "single";

  // --- Single mode (SPEC §3.1, unchanged behaviour from pre-M15) ---------
  private acqState: AcquisitionUiState = initialAcquisitionState();
  /** What the device reported it will actually do — traces are placed/scaled from this, never from the request. */
  private effective: { cfg: AcqConfig; calibration: ChannelCalibration[] } | null = null;
  private triggerForm: TriggerFormState = { enabled: false, channel: 0, slope: "rising", level: 0 };
  /** The user typed a trigger level; until then it follows the signal (`updateDefaultTriggerLevel`). */
  private triggerLevelSet = false;
  /** The recording whose Delete was clicked once, and the timer that forgets it. */
  private deleteArmed: { readonly rec: number; readonly atMs: number; readonly timer: ReturnType<typeof setTimeout> } | null = null;
  /** The rows of `renderStoredRecordings`, by recording number. */
  private readonly storedRows = new Map<number, StoredRecordingRow>();
  /** When the recording in `liveRecId` started, which its number alone does not say (`recordingIsGone`). */
  private liveRecStartedMs: number | null = null;
  /** Counts pattern searches and waits, so a late answer never replaces a newer one. */
  private searchRequest = 0;
  private waitRequest = 0;

  // --- Live mode (SPEC §5.5) ----------------------------------------------
  private liveRecId: number | null = null;
  /** The recording that was on screen when it went from the server; the status line says so until the next Start. */
  private goneRecId: number | null = null;
  private liveViewId: number | null = null;
  /**
   * View frames applied since Live mode last started, mirrored to
   * `data-live-frames` on this element. A live plot of a fast signal can
   * legitimately look identical frame to frame (every lane a solid toggled
   * band), so "is it still streaming?" is answered by counting, not by
   * comparing pixels — for the e2e test and for anyone inspecting the page.
   */
  private liveFrameCount = 0;
  private liveViewState: LiveViewState = initialLiveViewState();
  private liveChannels: readonly RecChannel[] = [];
  private liveRateHz = 0;
  private liveRecordings: readonly RecordingSummary[] = [];
  private liveList: RecListResult | null = null;
  private liveListTimer: ReturnType<typeof setInterval> | null = null;
  private liveSnapshotCapture: string | null = null;
  /**
   * The newest time a drawn Live frame reached, seconds. `rec.list` reports
   * the recording's head once a second while frames move the view on every
   * tick, so the zoom/pan limit takes whichever is further along.
   */
  private liveFrameHeadSeconds = 0;
  /** When Live last switched between following and a fixed range, `performance.now()` ms. */
  private liveViewChangedAt = 0;
  private readonly viewportDebouncer: Debouncer<void> = debounce(300, () => this.flushViewUpdate());

  private rendererId: RendererId = DEFAULT_RENDERER_ID;
  private renderer: WaveformRenderer | null = null;
  private viewportUnsubscribe: (() => void) | null = null;
  private measurementStatuses: MeasurementStatus[] = [];
  /** What each capture measured from was, for the header of its block of results. */
  private captureInfos = new Map<string, CaptureInfo>();
  /** The capture `renderMeasurements` last treated as current; a different one now means re-marking the blocks. */
  private measurementsCurrentCapture: string | null = null;

  // --- Decode (SPEC §6, T21): capture.decode (Single) / rec.decode (Live) ---
  private decoders: readonly DecoderInfo[] = [];
  /** What `onDeviceChanged()` last built the controls from (B-65). */
  private controlsBuiltFrom: string | null = null;
  /** This client's own in-flight start or stop, so the toolbar never says "idle" over one (B-67). */
  private phase: StartPhase = "none";
  /** Set when Stop is pressed while a start is still unanswered: the start is undone as soon as it names what it created (B-67). */
  private cancelPendingStart = false;
  /** Whether the Live recording on screen was started by this tab, and so is this tab's to clean up (B-68). */
  private liveRecStartedHere = false;
  /**
   * Where the capture on screen starts on the plot's time axis, seconds — the
   * `t0Ns` its sample frames carry. Decoded annotations count from the start of
   * what was decoded, so they are placed against this (B-71).
   */
  private captureT0Seconds = 0;
  /**
   * The capture on screen so far, and the stream it came from: a capture
   * larger than one frame arrives as several, and drawing only the latest
   * left most of it off the plot (B-72).
   */
  private streamTraces = new TraceAccumulator();
  private streamTracesFor: number | null = null;
  /** Holds each decimated frame until the time it covers is known (#48). */
  private streamPlacer = new FrameSpanPlacer(0);
  /** How long the last redraw of the capture on screen took. */
  private streamRedrawMs = 0;
  /** Whether anything of the capture on screen has been handed to the renderer yet. */
  private streamDrawn = false;
  /** Whether the plot has shown any data since the page loaded; until then it carries a hint instead of a blank area. */
  private plotHasData = false;
  /** Where the trigger of the Single capture on screen fired, if it was triggered. */
  private captureTrigger: TriggerMarker | null = null;
  /** The stream this tab started itself: only its configuration (`effective`) is known here. */
  private ownStreamId: number | null = null;
  /** The device Single mode's capture was taken on: it says nothing about any other. */
  private captureDevice: string | null = null;
  /** A redraw of `streamTraces` already scheduled; frames arriving meanwhile join it. */
  private streamDrawTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Whether the redraws still widen the viewport to the whole capture: until
   * the user zooms or pans the plot, after which their view is theirs.
   */
  private streamViewFollows = true;
  /** The origin the annotations now on screen were placed against (B-71). */
  private decodeOriginSeconds = 0;
  private decodeRoleBindings: Map<ChannelRole, number | undefined> = new Map();
  /** Analog captures only: the channel each role is decoded against, `channel - minus` (SPEC §6.3, B-56). */
  private decodeRoleMinus: Map<ChannelRole, number | undefined> = new Map();
  private decodeThresholdMv: string | undefined;
  private decodeHysteresisMv: string | undefined;
  private decodeOptionInputs: Map<string, RawOptionValue> = new Map();
  private decodeAnnotations: readonly DecodedAnnotation[] = [];
  /** The rate the last decode ran at, for its summary; `null` for a decoder without one. */
  private decodeRate: DecodeRate | null = null;
  private decodeDumpMode: "text" | "hex" = "text";
  /** The sample rate of the last decode, so switching Text/Hex can redraw it. */
  private decodeSampleRateHz = 1;
  private decodeNoteEl!: HTMLElement;
  private decodeStartHintEl!: HTMLElement;
  /** A decode has been run on what is on screen, so an empty list means "nothing found". */
  private decodeRan = false;
  /** Counts decodes and resets, so that an answer that comes too late can be told and dropped. */
  private decodeRequest = 0;
  /** Decodes on their way to the server: one, and the newest waits for it. */
  private readonly decodeTurn = new NewestOnly();
  /** The decode's boxes as drawn, for a renderer built anew (a return to the tab, another renderer picked). */
  private decodeLanes: readonly AnnotationLane[] = [];
  /** Live mode: the recording range the list on screen covers completely; `null` when it was cut short. */
  private decodedRange: { readonly t0: number; readonly t1: number } | null = null;
  private decodeSummaryEl!: HTMLElement;
  private decodeSummaryLineEl!: HTMLElement;
  private decodeDumpControlsEl!: HTMLElement;
  private decodeDumpEl!: HTMLElement;
  /** Set once a decode has been applied in Live mode, so a viewport change re-decodes automatically (debounced) — never before the user has actually asked for a decode once. */
  private decodeActive = false;
  private readonly decodeDebouncer: Debouncer<void> = debounce(500, () => this.autoRedecode());

  protected override onInit(): void {
    // `min-h-0`/`flex-1` on the host and on the plot row below mirror
    // `modules/terminal/index.ts`'s layout: the toolbar is `flex-none`, the
    // row under it is the one flexible, definite-height region the plot
    // fills (SPEC §11.3 — never derived from content).
    this.className = "flex min-h-0 flex-1 flex-col overflow-hidden";
    this.innerHTML = `
      <div class="relative flex flex-none flex-wrap items-center gap-2 border-b border-awic-border bg-awic-bg-raised px-4 py-2">
        <label class="${LABEL}">Device <select id="device" class="${SELECT} w-56 truncate"></select></label>
        <!-- An icon with the note as its tooltip, never a line of text: the
             note comes and goes with the device, and the toolbar must not
             re-flow when it does. -->
        <span id="device-note" class="invisible flex-none cursor-help text-sm text-awic-fg-muted" aria-hidden="true">ⓘ</span>

        <div class="${SEGMENT_TRACK}" role="group" aria-label="Mode">
          <button id="mode-single" type="button" aria-pressed="true" class="${segmentClass(true)}">Single</button>
          <button id="mode-live" type="button" aria-pressed="false" class="${segmentClass(false)}">Live</button>
        </div>

        <button id="start" type="button" class="${BUTTON_BASE} ${BUTTON_PRIMARY}">Start</button>
        <button id="stop" type="button" class="${BUTTON_BASE} ${BUTTON_NEUTRAL}">Stop</button>
        <!-- Always present, disabled when they do not apply: a button that
             appears or disappears moves its neighbours under the pointer. -->
        <button id="follow" type="button" disabled class="${BUTTON_BASE} ${BUTTON_NEUTRAL}">Follow</button>
        <button id="snapshot" type="button" disabled class="${BUTTON_BASE} ${BUTTON_NEUTRAL}">Snapshot</button>

        <!-- SPEC 5.6: a server-drawn view of the current capture, to open,
             save or share. The same renderer an agent reaches through the
             render_view tool, so both see the same picture. -->
        <div class="relative">
          <button id="analyze-btn" type="button" class="${BUTTON_BASE} ${BUTTON_NEUTRAL}">Analyze</button>
          <div id="analyze-panel" hidden class="${POPOVER_PANEL}">
            <div id="analyze-channel-row" class="${POPOVER_ROW}">
              <label class="${LABEL}">Channel <select id="image-channel" class="${SELECT}"></select></label>
            </div>
            <div class="flex flex-col gap-1">
              <button data-image-kind="eye" type="button" class="${BUTTON_BASE} ${BUTTON_NEUTRAL} text-left">Eye diagram</button>
              <button data-image-kind="histogram" type="button" class="${BUTTON_BASE} ${BUTTON_NEUTRAL} text-left">Histogram</button>
              <button data-image-kind="anomalies" type="button" class="${BUTTON_BASE} ${BUTTON_NEUTRAL} text-left">Anomalies</button>
            </div>
            <div class="mt-1 border-t border-awic-border pt-2">
              <button data-image-kind="waveform" type="button" class="${BUTTON_BASE} ${BUTTON_NEUTRAL} w-full text-left">Open plot as image</button>
            </div>
          </div>
        </div>

        <div class="relative">
          <button id="popover-channels-btn" type="button" class="${BUTTON_BASE} ${BUTTON_NEUTRAL}">Channels &amp; ranges</button>
          <div id="popover-channels-panel" hidden class="${POPOVER_PANEL}">
            <div id="channels" class="flex flex-col gap-1"></div>
          </div>
        </div>

        <div id="popover-trigger-wrap" class="relative">
          <button id="popover-trigger-btn" type="button" class="${BUTTON_BASE} ${BUTTON_NEUTRAL}">Trigger</button>
          <div id="popover-trigger-panel" hidden class="${POPOVER_PANEL}">
            <div class="${POPOVER_ROW}">
              <label class="${LABEL}"><input id="trigger-enabled" type="checkbox" /> Edge trigger</label>
            </div>
            <div class="${POPOVER_ROW}">
              <label class="${LABEL}">Channel <select id="trigger-channel" class="${SELECT}"></select></label>
              <label class="${LABEL}">Slope
                <select id="trigger-slope" class="${SELECT}">
                  <option value="rising">Rising</option>
                  <option value="falling">Falling</option>
                </select>
              </label>
              <label id="trigger-level-label" class="${LABEL}">Level (V) <input id="trigger-level" type="number" step="0.1" value="0" class="${NUMBER_INPUT}" /></label>
            </div>
            <span id="trigger-hint" class="${HINT}"></span>
          </div>
        </div>

        <div class="relative">
          <button id="popover-acq-btn" type="button" class="${BUTTON_BASE} ${BUTTON_NEUTRAL}">Acquisition</button>
          <div id="popover-acq-panel" hidden class="${POPOVER_PANEL}">
            <div class="${POPOVER_ROW}">
              <label class="${LABEL}">Sample rate <select id="rate" class="${SELECT}"></select></label>
            </div>
            <div id="capture-row" class="${POPOVER_ROW}">
              <label class="${LABEL}">Capture time (ms) <input id="capture-ms" type="number" min="0.001" step="any" class="${NUMBER_INPUT}" /></label>
              <span id="capture-samples" class="${HINT}"></span>
            </div>
            <div id="live-window-row" hidden class="${POPOVER_ROW}">
              <label class="${LABEL}">Follow window (s) <input id="live-window" type="number" min="0.001" step="any" value="${DEFAULT_FOLLOW_WINDOW_S}" class="${NUMBER_INPUT}" /></label>
            </div>
          </div>
        </div>

        <div class="relative">
          <button id="popover-display-btn" type="button" class="${BUTTON_BASE} ${BUTTON_NEUTRAL}">Display</button>
          <div id="popover-display-panel" hidden class="${POPOVER_PANEL}">
            <div class="${POPOVER_ROW}">
              <label class="${LABEL}">Renderer <select id="renderer" class="${SELECT}"></select></label>
            </div>
            <span id="renderer-notice" class="${HINT}"></span>
            <div class="${POPOVER_ROW}">
              <label class="${LABEL}">Cursor A (s) <input id="cursor-a" type="number" step="any" class="${NUMBER_INPUT}" /></label>
              <label class="${LABEL}">Cursor B (s) <input id="cursor-b" type="number" step="any" class="${NUMBER_INPUT}" /></label>
            </div>
            <span id="cursor-readout" class="${HINT}"></span>
            <div class="${POPOVER_ROW}">
              <label class="${LABEL}">View start (s) <input id="view-start" type="number" step="any" class="${NUMBER_INPUT}" /></label>
              <label class="${LABEL}">View end (s) <input id="view-end" type="number" step="any" class="${NUMBER_INPUT}" /></label>
            </div>
            <span class="${HINT}">On the plot: wheel or pinch to zoom, drag, Shift+wheel or a sideways swipe to pan, double-click to fit.</span>
          </div>
        </div>

        <!-- A slot of fixed height and basis for the status: its text changes
             with every state, and wrapping it used to push the plot up and
             down. Long text is cut and kept whole in the tooltip. -->
        <div class="flex h-9 min-w-0 flex-1 basis-64 flex-col justify-center leading-tight">
          <span id="acq-status" class="truncate text-sm font-medium">idle</span>
          <span id="rec-status" class="${HINT} truncate"></span>
        </div>

        <button id="panel-toggle" type="button" class="${BUTTON_BASE} ${BUTTON_NEUTRAL}">Panel</button>
      </div>

      <div class="relative flex min-h-0 flex-1">
        <div class="relative min-h-0 min-w-0 flex-1">
          <div id="plot" class="plot absolute inset-0 overflow-hidden bg-awic-bg [&>*]:h-full [&>*]:w-full"></div>
          <p id="plot-hint" class="pointer-events-none absolute inset-0 m-0 flex items-center justify-center p-6 text-center text-sm text-awic-fg-muted"></p>
          <div id="plot-cursors" aria-hidden="true" class="pointer-events-none absolute inset-0 overflow-hidden"></div>
          <div id="plot-coverage" aria-hidden="true" class="pointer-events-none absolute inset-0 overflow-hidden"></div>
          <div id="gap-banner" class="pointer-events-none absolute left-1/2 top-2 -translate-x-1/2 rounded-md bg-awic-danger-bg px-2 py-1 text-xs text-awic-danger empty:hidden"></div>
        </div>
        <!-- Beside the plot on a wide window; below ${SIDE_PANEL_DRAWER_PX}px it
             is a drawer over the plot's right edge, so it never squeezes the
             plot to a sliver. -->
        <aside id="side-panel" class="relative w-80 min-h-0 flex-none border-l border-awic-border bg-awic-bg-raised max-[900px]:absolute max-[900px]:inset-y-0 max-[900px]:right-0 max-[900px]:z-20 max-[900px]:max-w-[85%] max-[900px]:shadow-lg">
          <!--
            The side panel's content is absolutely positioned inside this
            "relative" host rather than laid out in normal flow (mirroring
            render/webgl2.ts's own GL/overlay canvas wrapper and
            modules/terminal/index.ts's #panes/pane pattern): an in-flow
            child's natural content height would otherwise propagate up
            through every ancestor's flex-1/min-h-0 pair (min-height:0 only
            lifts the floor, it does not cap growth) and inflate the page
            past the viewport the moment enough measurements/search results
            accumulate to exceed one screen — exactly the "Plotly growth
            bug" SPEC 11.3 warns about, just reached from a list of rows
            instead of a chart. Being out-of-flow, this div's own
            overflow-y-auto scrollbar is what absorbs that content instead,
            and the page never does.
          -->
          <div class="absolute inset-0 overflow-y-auto p-3">
            <section class="mb-4">
              <h3 class="${SIDE_SECTION_TITLE}">Measurements</h3>
              <p class="${HINT} mb-2">
                Measured by the server on the full-resolution capture, not on what the plot shows.
                A value that cannot be measured says why. Each capture gets its own block; results
                from an earlier capture are marked as such.
              </p>
              <div id="measurements"></div>
            </section>
            <section id="snapshot-section" hidden class="mb-4">
              <h3 class="${SIDE_SECTION_TITLE}">Snapshot</h3>
              <p id="snapshot-status" class="${HINT} mb-2">Click Snapshot to capture the visible range.</p>
              <div id="snapshot-channels" class="flex flex-col gap-1"></div>
            </section>
            <section id="search-section" hidden>
              <h3 class="${SIDE_SECTION_TITLE}">Pattern search</h3>
              <p id="search-examples" class="${HINT} mb-2"></p>
              <div class="mb-2 flex flex-wrap items-center gap-2">
                <input id="search-pattern" type="text" placeholder="pattern" class="min-w-0 flex-1 ${SELECT}" />
                <button id="search-btn" type="button" class="${BUTTON_BASE} ${BUTTON_NEUTRAL}">Search</button>
              </div>
              <p id="search-error" role="alert" class="mb-2 text-xs text-awic-danger empty:hidden"></p>
              <div id="search-results" class="mb-3 flex flex-col gap-1"></div>
              <div class="mb-1 flex flex-wrap items-center gap-2">
                <label class="${LABEL}">Timeout (s) <input id="wait-timeout" type="number" min="1" step="1" value="10" class="${NUMBER_INPUT}" /></label>
                <button id="wait-btn" type="button" class="${BUTTON_BASE} ${BUTTON_NEUTRAL}">Wait for pattern</button>
              </div>
              <p id="wait-status" role="status" class="${HINT}"></p>
            </section>
            <section id="stored-section" hidden class="mt-4">
              <h3 id="stored-title" tabindex="-1" class="${SIDE_SECTION_TITLE}">Recordings on the server</h3>
              <p id="stored-memory" class="${HINT} mb-2"></p>
              <div id="stored-recordings" class="flex flex-col gap-2"></div>
              <p id="stored-status" role="status" class="${HINT} mt-2 empty:hidden"></p>
            </section>
            <section id="decode-section" class="mt-4">
              <h3 class="${SIDE_SECTION_TITLE}">Decode</h3>
              <p class="${HINT} mb-2">
                UART, I&sup2;C, SPI, CAN or 1-Wire over the current capture (Single) or the visible
                recording range (Live). On an analog capture a role can take a second channel to
                subtract (CANH − CANL), and the threshold is found for you unless you set it.
              </p>
              <div class="mb-2 flex flex-wrap items-center gap-2">
                <label class="${LABEL}">Protocol <select id="decode-decoder" class="${SELECT}"></select></label>
              </div>
              <div id="decode-roles" class="mb-2 flex flex-col gap-1"></div>
              <div id="decode-options" class="mb-2 flex flex-col gap-1"></div>
              <button id="decode-apply" type="button" class="${BUTTON_BASE} ${BUTTON_NEUTRAL}">Decode</button>
              <p id="decode-error" role="alert" class="mt-2 text-xs text-awic-danger empty:hidden"></p>
              <p id="decode-note" class="mt-2 text-xs empty:hidden"></p>
              <p id="decode-start-hint" class="${HINT} mt-2 empty:hidden"></p>
              <div id="decode-summary" hidden class="mt-2 flex flex-col gap-1">
                <p id="decode-summary-line" class="text-xs font-medium"></p>
                <div id="decode-dump-controls" class="flex items-center gap-1">
                  <div class="${SEGMENT_TRACK}" role="group" aria-label="Data view">
                    <button data-dump="text" type="button" aria-pressed="true" class="${segmentClass(true, "small")}">Text</button>
                    <button data-dump="hex" type="button" aria-pressed="false" class="${segmentClass(false, "small")}">Hex</button>
                  </div>
                  <button id="decode-copy" type="button" class="${BUTTON_BASE} ${BUTTON_NEUTRAL} ml-auto text-xs">Copy</button>
                </div>
                <pre id="decode-dump" class="max-h-48 overflow-auto rounded border border-awic-border bg-awic-bg p-2 font-mono text-xs"></pre>
              </div>
              <div id="decode-frames" class="mt-2 flex flex-col gap-1"></div>
            </section>
          </div>
        </aside>
      </div>
    `;

    this.plotEl = this.requireEl("#plot");
    this.sidePanelEl = this.requireEl("#side-panel");
    this.panelToggleEl = this.requireEl("#panel-toggle");
    this.deviceSelectEl = this.requireEl<HTMLSelectElement>("#device");
    this.deviceNoteEl = this.requireEl("#device-note");
    this.modeSingleEl = this.requireEl("#mode-single");
    this.modeLiveEl = this.requireEl("#mode-live");
    this.startButtonEl = this.requireEl("#start");
    this.stopButtonEl = this.requireEl("#stop");
    this.followButtonEl = this.requireEl("#follow");
    this.snapshotButtonEl = this.requireEl("#snapshot");
    this.analyzeButtonEl = this.requireEl("#analyze-btn");
    this.analyzePanelEl = this.requireEl("#analyze-panel");
    this.analyzeChannelRowEl = this.requireEl("#analyze-channel-row");
    this.imageChannelEl = this.requireEl("#image-channel");
    this.acqStatusEl = this.requireEl("#acq-status");
    this.recStatusEl = this.requireEl("#rec-status");
    this.gapBannerEl = this.requireEl("#gap-banner");
    this.plotHintEl = this.requireEl("#plot-hint");
    this.coverageOverlay = new CoverageOverlay(this.requireEl("#plot-coverage"));
    this.cursorOverlay = new CursorOverlay(this.requireEl("#plot-cursors"));

    this.channelsPopoverBtn = this.requireEl("#popover-channels-btn");
    this.channelsPopoverPanel = this.requireEl("#popover-channels-panel");
    this.triggerPopoverBtn = this.requireEl("#popover-trigger-btn");
    this.triggerPopoverPanel = this.requireEl("#popover-trigger-panel");
    this.acqPopoverBtn = this.requireEl("#popover-acq-btn");
    this.acqPopoverPanel = this.requireEl("#popover-acq-panel");
    this.displayPopoverBtn = this.requireEl("#popover-display-btn");
    this.displayPopoverPanel = this.requireEl("#popover-display-panel");

    this.channelsEl = this.requireEl("#channels");
    this.rateSelectEl = this.requireEl("#rate");
    this.captureRowEl = this.requireEl("#capture-row");
    this.captureMsEl = this.requireEl("#capture-ms");
    this.captureSamplesEl = this.requireEl("#capture-samples");
    this.liveWindowRowEl = this.requireEl("#live-window-row");
    this.liveWindowInputEl = this.requireEl("#live-window");
    this.triggerEnabledEl = this.requireEl("#trigger-enabled");
    this.triggerChannelEl = this.requireEl("#trigger-channel");
    this.triggerSlopeEl = this.requireEl("#trigger-slope");
    this.triggerLevelEl = this.requireEl("#trigger-level");
    this.triggerLevelLabelEl = this.requireEl("#trigger-level-label");
    this.triggerHintEl = this.requireEl("#trigger-hint");
    this.rendererSelectEl = this.requireEl("#renderer");
    this.rendererNoticeEl = this.requireEl("#renderer-notice");
    this.cursorAEl = this.requireEl("#cursor-a");
    this.cursorBEl = this.requireEl("#cursor-b");
    this.cursorReadoutEl = this.requireEl("#cursor-readout");
    this.viewStartEl = this.requireEl("#view-start");
    this.viewEndEl = this.requireEl("#view-end");

    this.measurementsEl = this.requireEl("#measurements");
    this.snapshotSectionEl = this.requireEl("#snapshot-section");
    this.snapshotStatusEl = this.requireEl("#snapshot-status");
    this.snapshotChannelsEl = this.requireEl("#snapshot-channels");
    this.searchSectionEl = this.requireEl("#search-section");
    this.searchPatternEl = this.requireEl("#search-pattern");
    this.searchExamplesEl = this.requireEl("#search-examples");
    this.storedSectionEl = this.requireEl("#stored-section");
    this.storedMemoryEl = this.requireEl("#stored-memory");
    this.storedRecordingsEl = this.requireEl("#stored-recordings");
    this.storedTitleEl = this.requireEl("#stored-title");
    this.storedStatusEl = this.requireEl("#stored-status");
    this.searchButtonEl = this.requireEl("#search-btn");
    this.searchErrorEl = this.requireEl("#search-error");
    this.searchResultsEl = this.requireEl("#search-results");
    this.waitTimeoutEl = this.requireEl("#wait-timeout");
    this.waitButtonEl = this.requireEl("#wait-btn");
    this.waitStatusEl = this.requireEl("#wait-status");

    this.decodeDecoderEl = this.requireEl("#decode-decoder");
    this.decodeRolesEl = this.requireEl("#decode-roles");
    this.decodeOptionsEl = this.requireEl("#decode-options");
    this.decodeApplyEl = this.requireEl("#decode-apply");
    this.decodeErrorEl = this.requireEl("#decode-error");
    this.decodeFramesEl = this.requireEl("#decode-frames");
    this.decodeNoteEl = this.requireEl("#decode-note");
    this.decodeStartHintEl = this.requireEl("#decode-start-hint");
    this.decodeSummaryEl = this.requireEl("#decode-summary");
    this.decodeSummaryLineEl = this.requireEl("#decode-summary-line");
    this.decodeDumpControlsEl = this.requireEl("#decode-dump-controls");
    this.decodeDumpEl = this.requireEl("#decode-dump");

    this.renderRendererOptions();
    this.wireStaticControls();
    this.wirePopovers();
    // Closed by default on a narrow screen (SPEC §11.3); a normal desktop
    // width starts with it open, matching the module's pre-M15 behaviour of
    // always showing measurements. Crossing the width later does the same,
    // so a window narrowed with the panel open does not leave the plot a
    // sliver beside it.
    // `max-width: 899.98px`, not `900px`: Tailwind's `max-[900px]:` is
    // `width < 900px`, and the two must agree at exactly 900 px. Going wide
    // restores whatever the Panel button last chose on a wide window.
    const narrow = window.matchMedia(`(max-width: ${SIDE_PANEL_DRAWER_PX - 0.02}px)`);
    this.sidePanelEl.hidden = narrow.matches;
    narrow.addEventListener("change", (e) => {
      this.sidePanelEl.hidden = e.matches || !this.sidePanelOpenWide;
    });
    this.narrowLayout = narrow;
    this.renderPlotHint();
    // Subscriptions/timers start in activate() so an inactive-but-mounted module does no background work.
  }

  override activate(): void {
    this.unsubscribers.push(
      this.ctx.store.subscribe((state) => {
        this.devices = state.devices;
        this.renderDeviceOptions();
        this.renderGapBanner(state.streams);
      }),
    );
    this.unsubscribers.push(
      this.ctx.ws.events.on((event) => {
        if (event.event === "acq.state") {
          this.acqState = applyAcqStateEvent(this.acqState, event);
          this.renderAcqStatus();
          // The capture's end places a decimated last frame still held (#48).
          if (event.stream === this.streamTracesFor && (event.state === "stopped" || event.state === "error")) {
            this.addStreamFrames(this.streamPlacer.finish(this.captureT0Seconds + this.streamTimebaseSeconds()));
            // A redraw still waiting may have backed off for seconds: nothing more is coming.
            if (this.streamDrawTimer !== null) {
              this.cancelStreamDraw();
              this.drawStreamTraces(event.stream);
            }
          }
        } else if (event.event === "rec.state") {
          // Any recording, not only this tab's: one an agent or another tab
          // starts or stops holds the selected device just the same (B-31).
          void this.refreshLiveList();
        }
      }),
    );
    this.unsubscribers.push(
      this.ctx.ws.frames.on((frame) => {
        // Also while Live is on screen: the capture goes on, and frames skipped
        // here would be holes in it on the way back to Single.
        if (frame.header.streamId !== this.acqState.streamId || !this.renderer) return;
        if (this.streamTracesFor !== frame.header.streamId) {
          // The same origin the traces are placed at, so the frame list and the
          // plot share one axis (B-71) - the capture's first frame, where its
          // decoded annotations count from, not whichever frame came last.
          this.captureT0Seconds = Number(frame.header.t0Ns) / 1e9;
          this.cancelStreamDraw();
          this.streamTraces = new TraceAccumulator();
          this.streamPlacer = new FrameSpanPlacer(this.streamRateHz());
          this.streamTracesFor = frame.header.streamId;
          this.streamBounds = null;
          this.streamCoarse = [];
          this.streamViewFollows = true;
          this.streamDrawn = false;
          this.streamRedrawMs = 0;
          this.captureTrigger = null;
        }
        this.addStreamFrames(this.streamPlacer.push(frame));
      }),
    );
    this.unsubscribers.push(
      this.ctx.ws.viewFrames.on((frame) => {
        const renderer = this.renderer;
        if (this.mode !== "live" || frame.header.viewId !== this.liveViewId || !renderer) return;
        if (!frame.header.flags.follow) this.fixedFramesDue = Math.max(0, this.fixedFramesDue - 1);
        // Frames still in flight for the view the user just left: a follow
        // frame after a zoom or pan, or a fixed-range one after Follow. Drawn,
        // they replaced the traces with data outside the new view and the
        // plot went blank until the server caught up; skipped, the old traces
        // stay on screen, scaled, until the right data arrives. Only for a
        // while, though: if the view change never reached the server, its
        // frames keep the old flag, and skipping them for good would freeze
        // the plot. Past the grace period they are drawn and the change is
        // sent again.
        if (frame.header.flags.follow !== this.liveViewState.following) {
          if (performance.now() - this.liveViewChangedAt < LIVE_VIEW_CHANGE_GRACE_MS) return;
          this.liveViewChangedAt = performance.now();
          this.fixedFramesDue = 0;
          this.recStatusEl.textContent = "view change not applied yet — sending it again";
          this.recStatusEl.title = this.recStatusEl.textContent;
          this.flushViewUpdate();
        }
        const traces = viewFrameToTraces(frame, { rateHz: this.liveRateHz, channels: this.liveChannels });
        renderer.setTraces({ traces });
        const loaded = tracesTimeBounds(traces);
        this.liveLoaded = loaded;
        // An answer to a view the user has since changed again is not the last word.
        if (this.liveViewAsked && (this.liveViewState.following || this.fixedFramesDue === 0)) this.liveViewPending = false;
        this.liveFrameCount += 1;
        this.dataset.liveFrames = String(this.liveFrameCount);
        this.markPlotHasData();
        // A follow view's frames slide forward as the recording grows; a
        // renderer only auto-fits its viewport once (its own contract, SPEC
        // §5.3), so Live mode must drive it explicitly on every frame while
        // following, or the plot would freeze at its very first window.
        // While paused, the user's own fixed range (already applied via
        // `renderer.setViewport()` when they zoomed/panned) must not be
        // fought over on every incoming frame. Bounds come from the traces
        // just built, not the header (see `tracesTimeBounds`'s doc comment):
        // a digital-runs frame's `item_count` counts runs, not samples.
        if (this.liveViewState.following) {
          if (loaded) {
            renderer.setViewport(loaded.t0, loaded.t1);
            this.showViewRange(loaded.t0, loaded.t1);
            if (loaded.t1 > this.liveFrameHeadSeconds) {
              this.liveFrameHeadSeconds = loaded.t1;
              this.renderTimeLimits();
            }
          }
        }
        this.renderCoverage();
      }),
    );
    // The plot follows the app's theme (SPEC §11.1): CSS handles every other
    // element via custom properties, but a renderer draws into its own
    // canvas/SVG with inline colors, so it needs an explicit re-apply on
    // every switch — including the OS preference changing under a "system"
    // choice, which `ThemeController` also reports here.
    this.unsubscribers.push(this.ctx.theme.changes.on(() => this.applyPlotTheme()));
    this.plotResizeObserver = new ResizeObserver(() => {
      if (this.mode === "live" && this.liveViewId !== null) this.viewportDebouncer.call(undefined);
    });
    this.plotResizeObserver.observe(this.plotEl);
    this.updateLiveListPolling();
    this.mountRenderer();
    this.restorePlot();
    // `decode.list` is static (no server state to go stale), but the very
    // first `activate()` can race a socket that is still `CONNECTING` — a
    // `send()` right then throws synchronously and this fetch would
    // otherwise fail silently forever (mirrors `modules/terminal/index.ts`'s
    // `refreshSources`-on-reconnect pattern for exactly the same reason).
    this.unsubscribers.push(
      this.ctx.ws.connectionState.on((state) => {
        if (state === "connected") {
          this.refreshDecoders();
          void this.refreshLiveList();
        }
      }),
    );
    this.refreshDecoders();
    // Recordings too, on load and on every reconnect: a reloaded page used to
    // know nothing of a recording it had not started until Start was pressed
    // in Live mode, so an orphaned one held the device with Stop disabled
    // (B-31). Listed, `liveRecordingOnDevice` sees it in either mode.
    void this.refreshLiveList();
  }

  private refreshDecoders(): void {
    this.ctx.ws.send("decode.list", {}).then(
      (result) => {
        this.decoders = result.decoders;
        this.renderDecodeDecoderOptions();
      },
      () => {
        // Surfaced centrally via ws.errors; the next reconnect (or the
        // periodic retry above) tries again — the Decode section just stays
        // empty until then.
      },
    );
  }

  override deactivate(): void {
    for (const unsubscribe of this.unsubscribers.splice(0)) unsubscribe();
    this.viewportUnsubscribe?.();
    this.viewportUnsubscribe = null;
    this.renderer?.destroy();
    this.renderer = null;
    this.plotResizeObserver?.disconnect();
    this.plotResizeObserver = null;
    this.viewportDebouncer.cancel();
    this.decodeDebouncer.cancel();
    this.stopLiveListPolling();
    this.cancelStreamDraw();
  }

  // ---------------------------------------------------------------------
  // Device selection & capability-driven channel controls (SPEC §5.1, §5.2)
  // ---------------------------------------------------------------------

  private renderDeviceOptions(): void {
    const previous = this.selectedDeviceId;
    this.deviceSelectEl.replaceChildren();
    for (const device of this.devices) {
      const option = document.createElement("option");
      option.value = device.id;
      // Labelled by bus-path location (SPEC §5.1), never by model name.
      option.textContent = deviceDisplayLabel(device);
      // Not read by this module itself — a plain DOM signal of what kind of
      // channels the device offers, useful to anything driving the picker
      // from outside (e2e among them) without re-deriving it from
      // `capabilities()` a second time.
      const controls = buildControlSchema(device.capabilities).channels;
      option.dataset.capability = controls.some(isAnalogControl)
        ? controls.some(isDigitalControl)
          ? "mixed"
          : "analog"
        : controls.some(isDigitalControl)
          ? "digital"
          : "none";
      this.deviceSelectEl.appendChild(option);
    }
    const selection = chooseSelection(this.devices, previous, this.selectedDeviceInfo);
    if (selection.departed && selection.info) {
      const option = document.createElement("option");
      option.value = selection.info.id;
      option.textContent = `${deviceDisplayLabel(selection.info)} — not connected`;
      option.dataset.disconnected = "true";
      this.deviceSelectEl.appendChild(option);
    }
    this.selectedDeviceId = selection.id;
    this.selectedDeviceInfo = selection.info;
    if (this.selectedDeviceId) this.deviceSelectEl.value = this.selectedDeviceId;
    // Only rebuild the controls when there is something new to build them
    // from. Every device-state update used to land here — and a Start causes
    // one — so the rate, ranges, offsets and trigger channel were reset to
    // defaults between the first capture and every later one (B-65).
    const fingerprint = controlsFingerprint(this.selectedDeviceId, this.selectedDeviceInfo?.capabilities);
    if (fingerprint !== this.controlsBuiltFrom) {
      this.controlsBuiltFrom = fingerprint;
      this.onDeviceChanged();
    }
    this.renderRunStopButtons();
    this.renderPlotHint();
  }

  /** The selected device is known but not on the bus right now. */
  private selectedDeviceGone(): boolean {
    return this.selectedDeviceId !== null && !this.devices.some((d) => d.id === this.selectedDeviceId);
  }

  private onDeviceChanged(): void {
    const device = this.selectedDeviceInfo;
    const note = device ? collisionNote(device.vid, device.pid) : null;
    this.deviceNoteEl.title = note ?? "";
    this.deviceNoteEl.classList.toggle("invisible", note === null);
    this.deviceNoteEl.setAttribute("aria-hidden", String(note === null));
    if (note !== null) this.deviceNoteEl.setAttribute("aria-label", note);
    this.schema = buildControlSchema(device?.capabilities ?? []);
    this.channelState = this.schema.channels.map(
      (control): ChannelUiState => ({
        control,
        enabled: true,
        rangeV: isAnalogControl(control) ? (control.rangesV[0] ?? 5) : 5,
        offsetV: 0,
      }),
    );
    this.renderChannelControls();
    this.renderRateOptions();
    this.captureMsEl.value = String(this.defaultCaptureMs());
    this.renderTriggerChannelOptions();
    this.renderSearchExamples();
    this.mountRenderer();
    this.resetDecodeResults();
    this.renderDecodeRoles();
    // Its own capture, when coming back to a device that has one.
    if (this.mode === "single") this.showStreamTraces();
    // Another device may be free, or held by a recording, right now.
    this.renderAcqStatus();
  }

  private renderChannelControls(): void {
    this.channelsEl.replaceChildren();
    if (this.channelState.length === 0) {
      const empty = document.createElement("p");
      empty.className = HINT;
      empty.textContent = "No analog or digital capability on this device.";
      this.channelsEl.appendChild(empty);
      return;
    }
    for (const state of this.channelState) {
      const row = document.createElement("div");
      row.className = "flex flex-wrap items-center gap-3 py-0.5";

      const enable = document.createElement("input");
      enable.type = "checkbox";
      enable.checked = state.enabled;
      enable.addEventListener("change", () => {
        state.enabled = enable.checked;
        this.applyLayout();
      });

      const label = document.createElement("span");
      label.className = "min-w-12 font-semibold";
      label.textContent = state.control.label;

      row.append(enable, label);

      if (isAnalogControl(state.control)) {
        const rangeSelect = document.createElement("select");
        rangeSelect.className = SELECT;
        for (const rangeV of state.control.rangesV) {
          const option = document.createElement("option");
          option.value = String(rangeV);
          option.textContent = `${rangeV} V`;
          rangeSelect.appendChild(option);
        }
        rangeSelect.value = String(state.rangeV);
        rangeSelect.addEventListener("change", () => {
          state.rangeV = Number(rangeSelect.value);
          this.applyLayout();
        });

        const offsetInput = document.createElement("input");
        offsetInput.type = "number";
        offsetInput.step = "any";
        offsetInput.className = NUMBER_INPUT;
        offsetInput.value = String(state.offsetV);
        // `input`, not `change`: a number field fires `change` only when it
        // loses focus or takes Enter, and a lane that moves as the number is
        // typed is the whole point of the control.
        offsetInput.addEventListener("input", () => {
          state.offsetV = Number(offsetInput.value) || 0;
          this.applyLayout();
        });

        const rangeLabel = document.createElement("label");
        rangeLabel.className = LABEL;
        rangeLabel.append("Range ", rangeSelect);
        const offsetLabel = document.createElement("label");
        offsetLabel.className = LABEL;
        offsetLabel.append("Offset (V) ", offsetInput);
        row.append(rangeLabel, offsetLabel);

        // Single mode only: measuring a live-recorded channel needs a
        // snapshot first (the "Snapshot" side-panel section), since there is
        // no one finite capture handle for a still-growing recording.
        if (this.mode === "single")
          row.append(
            this.buildMeasureControl(
              state.control.channel,
              state.control.label,
              "analog",
              () => this.singleCapture(),
              () => this.effective?.calibration.find((c) => c.channel === state.control.channel)?.scale,
            ),
          );
      } else if (this.mode === "single") {
        row.append(
          this.buildMeasureControl(state.control.channel, state.control.label, "digital", () => this.singleCapture()),
        );
      }

      this.channelsEl.appendChild(row);
    }
    this.refreshMeasureButtons();
  }

  private renderRateOptions(): void {
    this.rateSelectEl.replaceChildren();
    for (const rateHz of this.schema.sampleRatesHz) {
      const option = document.createElement("option");
      option.value = String(rateHz);
      // The digital rate ladder spans 20 kS/s..24 MS/s; always
      // labelling in MS/s would show "0.02 MS/s" for the low end.
      option.textContent = formatSampleRate(rateHz);
      this.rateSelectEl.appendChild(option);
    }
    // Default to the fastest available rate, not whichever the ladder
    // happens to list first (a plain <select> otherwise defaults to its
    // first <option> — Analog's own `rates_hz` already lists fastest-first,
    // but the Digital ladder lists slowest-first, and every
    // existing capability effectively defaulted to its ceiling when it had
    // only one rate to offer).
    if (this.schema.sampleRatesHz.length > 0) {
      this.rateSelectEl.value = String(Math.max(...this.schema.sampleRatesHz));
    }
  }

  private renderTriggerChannelOptions(): void {
    this.triggerChannelEl.replaceChildren();
    for (const control of this.schema.channels) {
      const option = document.createElement("option");
      option.value = String(control.channel);
      option.textContent = control.label;
      this.triggerChannelEl.appendChild(option);
    }
    // Another device may not have the channel, and its levels are its own.
    const channel = this.schema.channels.some((c) => c.channel === this.triggerForm.channel)
      ? this.triggerForm.channel
      : (this.schema.channels[0]?.channel ?? 0);
    this.triggerForm = { ...this.triggerForm, channel };
    this.triggerChannelEl.value = String(channel);
    this.triggerLevelSet = false;
    this.updateDefaultTriggerLevel();
  }

  /** Keeps the trigger level on the signal last captured until the user sets one (`defaultTriggerLevel`). */
  private updateDefaultTriggerLevel(): void {
    const state = this.channelState.find((c) => c.control.channel === this.triggerForm.channel);
    const analog = state !== undefined && isAnalogControl(state.control);
    this.triggerLevelLabelEl.hidden = !analog; // a digital line has edges, no volts
    if (this.triggerLevelSet) return;
    const seen = this.captureIsOfSelectedDevice() ? analogExtremes(this.streamTraces.current(), this.triggerForm.channel) : null;
    const level = analog ? defaultTriggerLevel(state.rangeV, seen) : 0;
    this.triggerForm = { ...this.triggerForm, level };
    this.triggerLevelEl.value = String(level);
  }

  private currentRateHz(): number {
    return Number(this.rateSelectEl.value) || this.schema.sampleRatesHz[0] || 0;
  }

  private currentSamples(): number {
    return samplesForCapture(Number(this.captureMsEl.value), this.currentRateHz(), this.defaultCaptureMs());
  }

  private defaultCaptureMs(): number {
    return defaultCaptureMs(this.schema.channels.some(isAnalogControl));
  }

  private currentFollowWindowSeconds(): number {
    return Number(this.liveWindowInputEl.value) || DEFAULT_FOLLOW_WINDOW_S;
  }

  // ---------------------------------------------------------------------
  // Mode switch (SPEC §5.5) and popovers (SPEC §11.3)
  // ---------------------------------------------------------------------

  private setMode(mode: GraphMode): void {
    if (this.mode === mode) return;
    this.mode = mode;
    setSegment(this.modeSingleEl, mode === "single");
    setSegment(this.modeLiveEl, mode === "live");
    // Trigger only applies to a finite, triggered Single capture (SPEC §5.5's
    // table). Disabled rather than hidden, like Follow and Snapshot, so the
    // toolbar keeps its shape across modes.
    this.triggerPopoverBtn.disabled = mode === "live";
    this.triggerPopoverBtn.title = mode === "live" ? "Trigger applies to Single captures" : "";
    if (mode === "live") this.triggerPopover?.close();
    this.captureRowEl.hidden = mode === "live";
    this.liveWindowRowEl.hidden = mode !== "live";
    this.snapshotSectionEl.hidden = mode !== "live";
    // "not recording" means nothing in Single mode.
    if (mode === "single") this.recStatusEl.textContent = "";
    this.searchSectionEl.hidden = mode !== "live";
    this.renderSearchExamples();
    this.renderStoredRecordings();
    this.updateLiveListPolling();
    if (mode === "live") void this.refreshLiveList();
    this.renderChannelControls(); // Measure buttons only show in Single mode
    this.refreshImageControls();
    // The status line reads differently per mode, and kept the old mode's text
    // until the next event: "idle" over a running capture, or for good over one
    // that had ended meanwhile.
    this.renderAcqStatus();
    this.renderLiveStatus();
    this.renderLiveButtons();
    this.renderMeasurements(); // which capture is the current one changed
    this.mountRenderer();
    this.resetDecodeResults();
    this.renderDecodeRoles();
    this.restorePlot();
  }

  /**
   * Puts a freshly mounted plot's own data back: the capture in Single, the
   * recording in Live. A mount starts empty, and a stopped recording sends
   * nothing by itself, so it used to look lost after a visit to Single.
   */
  private restorePlot(): void {
    this.renderer?.setAnnotations(this.decodeLanes);
    if (this.mode === "single") {
      this.showStreamTraces();
      return;
    }
    if (this.liveViewId === null) return;
    const { following, t0, t1 } = this.liveViewState;
    if (!following && t0 !== null && t1 !== null) {
      this.renderer?.setViewport(t0, t1);
      this.showViewRange(t0, t1);
    }
    this.flushViewUpdate();
  }

  /** Back in Single: the capture this tab has been collecting, in place of what Live left on the plot. */
  private showStreamTraces(): void {
    const renderer = this.renderer;
    if (!renderer || this.streamTracesFor === null || !this.captureIsOfSelectedDevice()) return;
    const traces = this.streamTraces.snapshot();
    if (traces.length === 0) return;
    renderer.setTraces({ traces });
    this.streamDrawn = true;
    this.streamViewFollows = true;
    const bounds = tracesTimeBounds(traces);
    this.streamBounds = bounds;
    if (bounds) {
      renderer.setViewport(bounds.t0, bounds.t1);
      this.showViewRange(bounds.t0, bounds.t1);
    }
    // The first frame may have arrived while Live was on screen, which skips
    // the first draw that places the trigger marker.
    this.captureTrigger ??= this.triggerMarkerForCapture();
    this.renderTriggerMarker();
    this.markPlotHasData();
  }

  /** Wires one `Popover` per settings button — closes on Escape/outside-click, never affects layout (each panel is `absolute`, SPEC §11.3). */
  private wirePopovers(): void {
    const wire = (anchor: HTMLButtonElement, panel: HTMLElement): Popover => {
      const popover = new Popover(anchor, panel, { onChange: (open) => (panel.hidden = !open) });
      anchor.addEventListener("click", () => popover.toggle());
      return popover;
    };
    this.triggerPopover = wire(this.triggerPopoverBtn, this.triggerPopoverPanel);
    this.triggerPopoverBtn.addEventListener("click", () => this.updateDefaultTriggerLevel());
    this.analyzePopover = wire(this.analyzeButtonEl, this.analyzePanelEl);
    this.popovers = [
      this.analyzePopover,
      wire(this.channelsPopoverBtn, this.channelsPopoverPanel),
      this.triggerPopover,
      wire(this.acqPopoverBtn, this.acqPopoverPanel),
      wire(this.displayPopoverBtn, this.displayPopoverPanel),
    ];
  }

  // ---------------------------------------------------------------------
  // Renderer abstraction (SPEC §5.3) — switchable at runtime
  // ---------------------------------------------------------------------

  private renderRendererOptions(): void {
    this.rendererSelectEl.replaceChildren();
    for (const id of listRenderers()) {
      const option = document.createElement("option");
      option.value = id;
      option.textContent = id;
      this.rendererSelectEl.appendChild(option);
    }
    this.rendererSelectEl.value = this.rendererId;
  }

  /** The panel layout for whichever mode is active (SPEC §5.5: Live uses the recording's own channel list once one exists). */
  private currentLayout(): { panels: ReturnType<typeof buildLayout>["panels"] } {
    const analogSettings = (channel: number): AnalogChannelSettings => {
      const state = this.channelState.find((c) => c.control.channel === channel && isAnalogControl(c.control));
      return { rangeV: state?.rangeV ?? 5, offsetV: state?.offsetV ?? 0 };
    };
    if (this.mode === "live" && this.liveChannels.length > 0) {
      return buildLayout(this.liveChannels.map(controlFromRecChannel), analogSettings);
    }
    const enabled = this.channelState.filter((c) => c.enabled).map((c) => c.control);
    return buildLayout(enabled, analogSettings);
  }

  private updateTriggerHint(): void {
    this.captureSamplesEl.textContent = `${this.currentSamples().toLocaleString("en-US")} samples per channel`;
    if (this.mode === "single") {
      const samples = this.currentSamples();
      this.triggerHintEl.textContent = `Trigger lands at the capture midpoint (sample ${triggerSampleIndex(samples)} of ${samples}).${this.schema.channels.some(isAnalogControl) ? TRIGGER_LEVEL_HINT : ""}`;
    } else {
      this.triggerHintEl.textContent = "";
    }
  }

  /**
   * A range, offset or channel-enable change: the panel layout moved, but the
   * plot is already mounted and its data has not changed.
   *
   * This used to re-`mount()`, which tears the canvases down and takes a fresh
   * WebGL context for every keystroke in an Offset field — against a browser
   * limit of a handful of live contexts — and is why those fields appeared to
   * do nothing (B-55). `setLayout` redraws the lanes in place.
   */
  private applyLayout(): void {
    this.updateTriggerHint();
    const renderer = this.renderer;
    if (!renderer || renderer.id !== this.rendererId) {
      this.mountRenderer();
      return;
    }
    renderer.setLayout(this.currentLayout());
  }

  private mountRenderer(): void {
    this.updateTriggerHint();

    let renderer: WaveformRenderer | null = this.renderer;
    if (this.rendererId !== renderer?.id) {
      renderer = this.replaceRenderer(this.rendererId);
    }
    if (!renderer) throw new Error("graph module: renderer was not constructed");
    // A mount starts empty; whoever fills it says what is on screen.
    this.viewRange = null;
    this.liveLoaded = null;
    this.renderCoverage(); // no cursors or marks over a plot that shows nothing
    const layout = this.currentLayout();
    try {
      renderer.mount(this.plotEl, layout);
      this.rendererNoticeEl.textContent = "";
      this.applyPlotTheme();
      this.renderTriggerMarker();
      this.renderTimeLimits();
      if (this.mode === "live") this.primeLiveViewport(renderer);
    } catch (err) {
      if (err instanceof RendererNotImplementedError) {
        this.rendererNoticeEl.textContent = `${err.rendererId} is not implemented yet — pick another renderer.`;
      } else if (err instanceof RendererUnavailableError) {
        // SPEC §5.3 task instructions: never leave a blank panel — fall back
        // to Plotly (always available; it's an SVG renderer) and say why.
        this.rendererId = "plotly";
        renderer = this.replaceRenderer(this.rendererId);
        renderer.mount(this.plotEl, layout);
        this.rendererNoticeEl.textContent = `${err.rendererId} is unavailable in this browser — showing Plotly instead.`;
        this.applyPlotTheme();
        if (this.mode === "live") this.primeLiveViewport(renderer);
        this.renderRendererOptions(); // reflect the forced fallback in the picker
      } else {
        throw err;
      }
    }
  }

  /**
   * Gives the renderer a non-null viewport before any Live-mode view frame
   * arrives. Every backend auto-fits its viewport on the very first
   * `setTraces()` call it ever receives after `mount()` (SPEC §5.3's `Trace`
   * doc comment: "the graph module has no other way to learn the range this
   * renderer picked for the very first frame") and reports it through
   * `onViewportChange` — indistinguishable, from this module's side, from
   * genuine user interaction. Live mode treats *any* such notification as
   * "the user paused following" (SPEC §5.5, `onRendererViewportChange`), so
   * without this, following would end itself after exactly one frame. The
   * view-frame handler immediately re-fits this placeholder to the real
   * data on the very next frame — following or not — so it is never visible
   * for more than one frame.
   */
  private primeLiveViewport(renderer: WaveformRenderer): void {
    renderer.setViewport(0, followWindowSeconds(this.currentFollowWindowSeconds()));
  }

  /** Destroys the current renderer (if any) and constructs+subscribes a fresh one for `id`, without mounting it. */
  private replaceRenderer(id: RendererId): WaveformRenderer {
    this.viewportUnsubscribe?.();
    this.renderer?.destroy();
    const renderer = createRenderer(id);
    this.viewportUnsubscribe = renderer.onViewportChange((t0, t1) => this.onRendererViewportChange(t0, t1));
    this.renderer = renderer;
    return renderer;
  }

  /**
   * A renderer reports a viewport change only for interaction the user did
   * directly on the plot (SPEC §5.3's `onViewportChange` doc comment) —
   * wheel-zoom, drag-pan, double-click-fit. In Live mode this is exactly
   * what "pauses following" (SPEC §5.5); in Single mode it just keeps the
   * view-range inputs truthful, as before M15.
   */
  private onRendererViewportChange(t0: number, t1: number): void {
    this.showViewRange(t0, t1);
    if (this.mode === "single") this.streamViewFollows = false;
    if (this.mode === "live" && this.liveViewId !== null) {
      this.setLiveViewState(pauseAtViewport(t0, t1));
      this.renderLiveStatus();
      this.viewportDebouncer.call(undefined);
      // SPEC T21: "Live mode re-decodes the visible range when the view
      // changes (debounced)" — only once a decode has actually been applied
      // once (`decodeActive`), never speculatively on every pan/zoom.
      if (this.decodeActive) this.decodeDebouncer.call(undefined);
    }
  }

  /**
   * Puts the range on screen into the View start/end fields. A field being
   * typed in is left alone: while following, the range moves 30 times a
   * second.
   */
  private showViewRange(t0: number, t1: number): void {
    for (const [el, t] of [[this.viewStartEl, t0], [this.viewEndEl, t1]] as const) {
      if (document.activeElement !== el) el.value = String(Number(t.toFixed(9)));
    }
    this.viewRange = { t0, t1 };
    this.renderCoverage();
  }

  /** Marks what is still loading, where the data ends and how much more there is (`view-coverage.ts`). */
  private renderCoverage(): void {
    const live = this.mode === "live";
    const recording = live ? this.liveRecordings.find((r) => r.rec === this.liveRecId) : undefined;
    const found = coverage({
      view: this.viewRange,
      loaded: live ? this.liveLoaded : this.streamBounds,
      limits: live ? this.liveLimits : captureLimits(this.streamBounds, this.streamTimebaseSeconds(), this.acqState.state === "running"),
      following: live && this.liveViewState.following,
      growing: live ? recording?.state === "recording" : this.acqState.state === "running",
      dropped: (recording?.first_sample ?? 0) > 0,
    });
    const margin = this.renderer?.id === "plotly" ? PLOTLY_MARGIN : { l: 0, r: 0 };
    this.coverageOverlay.setInsets(margin.l, margin.r);
    this.cursorOverlay.setInsets(margin.l, margin.r);
    this.renderCursorLines();
    this.coverageOverlay.render({
      ...found,
      view: this.viewRange,
      busy: this.phase === "starting" || (live ? this.liveViewId !== null && this.liveViewPending : this.acqState.state === "running"),
      note:
        !live && detailExhausted(this.viewRange, this.streamCoarse, this.plotPixelWidth())
          ? "Part of this arrived summarized: zooming in shows no more detail"
          : null,
    });
  }

  /** Re-reads AWIC's current theme colors off the plot's own element and applies them (SPEC §11.1). */
  private applyPlotTheme(): void {
    this.renderer?.setTheme(readThemeColors(this.plotEl));
  }

  private plotPixelWidth(): number {
    return Math.max(1, Math.round(this.plotEl.getBoundingClientRect().width));
  }

  // ---------------------------------------------------------------------
  // Single-mode acquisition (SPEC §3.1) — server authoritative (§11)
  // ---------------------------------------------------------------------

  private async onStart(): Promise<void> {
    const device = this.selectedDeviceId;
    if (!device) return;
    const enabled = this.channelState.filter((c) => c.enabled);
    const analog = enabled.every((c) => isAnalogControl(c.control)) && enabled.length > 0;
    this.updateDefaultTriggerLevel();
    const cfg = buildAcqConfig({
      rateHz: this.currentRateHz(),
      samples: this.currentSamples(),
      enabledChannels: enabled.map((c) => c.control.channel),
      trigger: this.triggerForm,
      rangesV: analog ? enabled.map((c) => c.rangeV) : undefined,
    });
    try {
      // This tab's own Live recording makes way for the capture; it stays
      // stopped, to go back to. A failure here keeps the capture from starting.
      const recording = this.liveRecordingOnDevice();
      if (recording?.state === "recording" && this.isOwnRecording(recording)) {
        await this.ctx.ws.send("rec.stop", { rec: recording.rec });
        await this.freezeStoppedLiveView();
      }
      const configured = await this.ctx.ws.send("acq.configure", { device, cfg });
      this.effective = { cfg: configured.cfg, calibration: configured.calibration };
      // Stream ids restart at 1 with the server, so a capture after a restart
      // can carry the id of the one on screen: forget it, or the new
      // capture's frames would be joined onto the old one's.
      this.cancelStreamDraw();
      this.streamTracesFor = null;
      // Another device's signal says nothing about this one's trigger level.
      if (this.captureDevice !== device) this.streamTraces = new TraceAccumulator();
      this.acqState = applyStarting(this.acqState);
      const started = await this.ctx.ws.send("acq.start", { device });
      this.captureInfos.set(started.capture, {
        capture: started.capture,
        takenAtMs: Date.now(),
        rateHz: configured.cfg.rate_hz,
        samples: configured.cfg.samples,
        source: "single",
      });
      this.acqState = applyStreamStarted(this.acqState, started);
      this.captureDevice = device;
      this.ownStreamId = started.stream;
      this.renderAcqStatus();
      this.resetDecodeResults(); // a fresh capture invalidates any previously decoded annotations
      this.refreshImageControls();
    } catch {
      // Surfaced centrally via ws.errors -> the shell's error banner; nothing more to do here.
    }
  }

  private async onStop(): Promise<void> {
    const stream = this.acqState.streamId;
    if (stream === null) return;
    try {
      await this.ctx.ws.send("acq.stop", { stream });
      this.acqState = applyStopped(this.acqState);
      this.renderAcqStatus();
    } catch {
      // Surfaced centrally via ws.errors.
    }
  }

  /** The driver's effective configuration, never the request: the hardware may run a different rate than was asked for. */
  private streamRateHz(): number {
    return this.effective?.cfg.rate_hz ?? this.currentRateHz();
  }

  /** How long the configured capture lasts, seconds. */
  private streamTimebaseSeconds(): number {
    const rateHz = this.streamRateHz();
    return rateHz > 0 ? (this.effective?.cfg.samples ?? this.currentSamples()) / rateHz : 0;
  }

  private streamTraceContext(frameSpanSeconds: number | undefined): TraceContext {
    const enabled = this.channelState.filter((c) => c.enabled);
    return {
      timebase: {
        rateHz: this.streamRateHz(),
        totalSamples: this.effective?.cfg.samples ?? this.currentSamples(),
        frameSpanSeconds,
      },
      calibrationForChannel: (channel) =>
        this.effective?.calibration.find((c) => c.channel === channel) ?? identityCalibration(channel),
      labelForChannel: (_kind, channel) => enabled.find((c) => c.control.channel === channel)?.control.label ?? `CH${channel}`,
      laneForChannel: (channel) => enabled.findIndex((c) => c.control.channel === channel),
      digitalChannels: enabled.filter((c) => isDigitalControl(c.control)).map((c) => c.control.channel),
    };
  }

  /** Adds placed frames to the capture on screen and draws it - at once the first time, then one redraw per 100 ms. */
  private addStreamFrames(placed: readonly PlacedFrame[]): void {
    const renderer = this.renderer;
    const streamId = this.streamTracesFor;
    if (placed.length === 0 || !renderer || streamId === null) return;
    for (const { frame, spanSeconds } of placed) {
      this.streamTraces.add(frameToTraces(frame, this.streamTraceContext(spanSeconds)));
      const coarse = coarseSpan(frame, spanSeconds ?? this.streamTimebaseSeconds());
      if (coarse) this.streamCoarse.push(coarse);
    }
    if (this.mode !== "single" || !this.captureIsOfSelectedDevice()) return;
    if (!this.streamDrawn) {
      this.streamDrawn = true;
      const traces = this.streamTraces.snapshot();
      renderer.setTraces({ traces });
      // A renderer's first-ever `setTraces` fits itself and reports that as a
      // viewport change, read as the user zooming - on a fresh page the view
      // then stayed on the first 8 ms frame of a 1.28 s capture. Nothing the
      // user did yet: keep widening (`primeLiveViewport` is Live's answer).
      this.streamViewFollows = true;
      // And it fits only that once: after Live, or any earlier capture, the
      // view stayed where it was and a capture that arrived in one frame was
      // drawn off screen until a double-click. Fit the new capture here.
      const bounds = tracesTimeBounds(traces);
      this.streamBounds = bounds;
      if (bounds) {
        renderer.setViewport(bounds.t0, bounds.t1);
        this.showViewRange(bounds.t0, bounds.t1);
      }
      this.captureTrigger = this.triggerMarkerForCapture();
      this.renderTriggerMarker();
      this.renderTimeLimits();
      this.markPlotHasData();
      return;
    }
    // Redrawing everything received so far on every frame is quadratic in
    // a slow capture's hundreds of small frames; a redraw every so often
    // keeps the picture current, and the capture's end draws all of it.
    this.streamDrawTimer ??= setTimeout(() => this.drawStreamTraces(streamId), streamRedrawDelayMs(this.streamRedrawMs));
  }

  private cancelStreamDraw(): void {
    if (this.streamDrawTimer !== null) clearTimeout(this.streamDrawTimer);
    this.streamDrawTimer = null;
  }

  /**
   * Where the capture now arriving was triggered: the effective trigger,
   * placed at the capture's midpoint sample (`triggerSampleIndex`), on the
   * plot's time axis. An analog channel also gets its level; a digital one
   * has none to draw.
   */
  private triggerMarkerForCapture(): TriggerMarker | null {
    // A capture an agent or another tab started on this device carries its
    // own trigger, which this tab does not know: no marker rather than one
    // for a trigger that was not used.
    if (this.streamTracesFor === null || this.streamTracesFor !== this.ownStreamId) return null;
    const cfg = this.effective?.cfg;
    const trigger = cfg?.trigger;
    const rateHz = this.streamRateHz();
    if (!cfg || !trigger || !(rateHz > 0)) return null;
    const control = this.channelState.find((c) => c.control.channel === trigger.channel)?.control;
    return {
      t: this.captureT0Seconds + triggerSampleIndex(cfg.samples) / rateHz,
      channel: trigger.channel,
      levelV: control && isAnalogControl(control) ? (trigger.level ?? null) : null,
    };
  }

  /** The trigger marker belongs to a Single capture; Live has none. */
  private renderTriggerMarker(): void {
    this.renderer?.setTrigger(this.mode === "single" && this.captureIsOfSelectedDevice() ? this.captureTrigger : null);
  }

  /**
   * How far the user may zoom out and pan. Single: the capture itself (the
   * renderer's default). Live: the recording's retained span, so panning
   * into history beyond the loaded window still works.
   */
  private renderTimeLimits(): void {
    const renderer = this.renderer;
    if (!renderer) return;
    renderer.setSampleRate(this.mode === "live" ? this.liveRateHz : this.streamRateHz());
    const summary =
      this.mode === "live" && this.liveRecId !== null
        ? this.liveRecordings.find((r) => r.rec === this.liveRecId)
        : undefined;
    if (!summary || !(summary.rate_hz > 0)) {
      renderer.setTimeLimits(null);
      this.liveLimits = null;
      this.renderCoverage();
      return;
    }
    this.liveLimits = {
      t0: summary.first_sample / summary.rate_hz,
      t1: Math.max(headSeconds(summary), this.liveFrameHeadSeconds),
    };
    renderer.setTimeLimits(this.liveLimits);
    this.renderCoverage();
    // A paused view that reaches past "now" gets one frame and no more: ask
    // again as the recording grows into it.
    const { viewRange: view, liveLoaded: loaded } = this;
    if (summary.state === "recording" && !this.liveViewState.following && !this.liveViewPending && view && loaded) {
      const wanted = Math.min(view.t1, this.liveLimits.t1);
      if (wanted - loaded.t1 > (view.t1 - view.t0) * 0.02) this.flushViewUpdate();
    }
  }

  private markPlotHasData(): void {
    if (this.plotHasData) return;
    this.plotHasData = true;
    this.renderPlotHint();
  }

  /** A line in the empty plot saying what to do, until the first data arrives. */
  private renderPlotHint(): void {
    this.plotHintEl.hidden = this.plotHasData;
    this.plotHintEl.textContent =
      this.devices.length === 0 && this.selectedDeviceId === null
        ? "No instrument found yet. Connect one; it appears under Device as soon as it is on the bus."
        : "Pick a device and press Start. In Single mode one capture is taken; Live records continuously.";
  }

  /** Draws the capture received so far for `streamId`, if it is still the one on screen. */
  private drawStreamTraces(streamId: number): void {
    this.streamDrawTimer = null;
    const renderer = this.renderer;
    if (this.mode !== "single" || this.streamTracesFor !== streamId || !renderer || !this.captureIsOfSelectedDevice()) return;
    const startedAt = performance.now();
    const traces = this.streamTraces.snapshot();
    renderer.setTraces({ traces });
    this.streamRedrawMs = performance.now() - startedAt;
    // A renderer fits its viewport to the first frame only (SPEC §5.3), so
    // the rest of the capture would land outside it: widen it as it grows -
    // unless the user has zoomed or panned meanwhile, which a redraw every
    // 100 ms would otherwise undo.
    const bounds = tracesTimeBounds(traces);
    this.streamBounds = bounds;
    this.renderCoverage();
    if (!this.streamViewFollows) return;
    if (bounds) {
      renderer.setViewport(bounds.t0, bounds.t1);
      this.showViewRange(bounds.t0, bounds.t1);
    }
  }

  /**
   * What holds the selected device, in whichever mode is on screen (B-66), and
   * this client's own pending start or stop (B-67).
   */
  /**
   * The recording that matters for the selected device: the one this tab is
   * watching, else any live one on that device — an agent's or another tab's
   * holds it just the same (SPEC §2.8).
   */
  private liveRecordingOnDevice(): RecordingSummary | null {
    const device = this.selectedDeviceId;
    if (device === null) return null;
    // Single is about the selected device only: a recording still running on
    // another one neither holds it nor is Single's Start's to end.
    const watched = this.liveRecordings.find(
      (r) => r.rec === this.liveRecId && (this.mode === "live" || r.device === device),
    );
    if (watched?.state === "recording") return watched;
    // A stopped recording kept on screen is history: a running one on the
    // device (an agent's) still holds it, and is the one Stop and Start mean.
    return this.liveRecordings.find((r) => r.device === device && r.state === "recording") ?? watched ?? null;
  }

  private isOwnRecording(recording: RecordingSummary): boolean {
    return this.liveRecStartedHere && recording.rec === this.liveRecId;
  }

  private currentActivity(): DeviceActivity {
    const recording = this.liveRecordingOnDevice();
    // A capture that ended says nothing about another device picked since.
    const ended = finishedCapture(this.acqState) !== null && !this.captureIsOfSelectedDevice();
    return deviceActivity({
      mode: this.mode,
      acq: ended ? initialAcquisitionState() : this.acqState,
      phase: this.phase,
      recording,
      watching: recording !== null && recording.rec === this.liveRecId,
      own: recording !== null && this.isOwnRecording(recording),
      captureSeconds: this.effective ? this.streamTimebaseSeconds() : 0,
    });
  }

  private renderAcqStatus(): void {
    const activity = this.currentActivity();
    const line = activityLine(activity);
    this.acqStatusEl.textContent = line;
    this.acqStatusEl.title = line;
    this.acqStatusEl.dataset.state = activity.kind;
    this.acqStatusEl.className = `truncate text-sm font-medium ${ACQ_STATUS_CLASS[activity.kind] ?? "text-awic-fg-muted"}`;
    this.renderRunStopButtons();
    this.refreshImageControls(); // a capture that ended can be measured now
    this.renderCoverage();
    // A new capture makes the results on screen history: re-mark them.
    if (this.currentImageCapture() !== this.measurementsCurrentCapture) this.renderMeasurements();
  }

  private renderGapBanner(streams: Readonly<Record<number, { readonly droppedTotal: number }>>): void {
    const streamId = this.acqState.streamId;
    const dropped = streamId !== null ? (streams[streamId]?.droppedTotal ?? 0) : 0;
    this.gapBannerEl.textContent = dropped > 0 ? `${dropped} frame(s) dropped on this stream — view may have gaps.` : "";
  }

  // ---------------------------------------------------------------------
  // Live mode (SPEC §5.5): rec.start/attach, follow view, pause/resume,
  // snapshot, pattern search/wait.
  // ---------------------------------------------------------------------

  private renderRunStopButtons(): void {
    const activity = this.currentActivity();
    this.startButtonEl.disabled = !activity.canStart || this.selectedDeviceGone();
    this.stopButtonEl.disabled = !activity.canStop;
  }

  private async onStartClick(): Promise<void> {
    // Before anything is sent: a second click in the window before the server
    // answers used to send a second start (B-67).
    if (this.phase !== "none") return;
    this.phase = "starting";
    this.cancelPendingStart = false;
    this.renderAcqStatus();
    try {
      if (this.mode === "single") await this.onStart();
      else await this.onStartLive();
    } finally {
      this.phase = "none";
      this.renderAcqStatus();
    }
    // Stop was pressed while the start was in flight; now that the reply has
    // named what it created, undo it.
    if (this.cancelPendingStart) {
      this.cancelPendingStart = false;
      await this.onStopClick();
    }
  }

  private async onStopClick(): Promise<void> {
    // A Stop during an unanswered start used to do nothing at all while the
    // run carried on (B-67): remember it instead.
    if (this.phase === "starting") {
      this.cancelPendingStart = true;
      return;
    }
    if (this.phase !== "none") return;
    // Decided before the phase changes: `deviceActivity` reports a pending
    // phase ahead of everything else, so routing on it after setting
    // "stopping" read "stopping" and sent the Stop to the mode default -
    // nowhere, with a recording still running (see `stopTarget`).
    const target = stopTarget(
      this.liveRecordingOnDevice()?.state === "recording",
      this.acqState.streamId !== null,
    );
    this.phase = "stopping";
    this.renderAcqStatus();
    try {
      // Routed by what actually holds the device, not by which mode is on
      // screen: a Stop that reaches the wrong path is an enabled button that
      // does nothing, which is what B-67 is about.
      switch (target) {
        case "recording":
          await this.onStopLive();
          break;
        case "stream":
          await this.onStop();
          break;
        default:
          if (this.mode === "live") await this.onStopLive();
          else await this.onStop();
      }
    } finally {
      this.phase = "none";
      this.renderAcqStatus();
    }
  }

  /**
   * Starts (or attaches to) a recording for the selected device (SPEC
   * §5.5, §2.8): "if `rec.list` already shows a recording for that device,
   * attach to it instead of starting another — recordings are server-owned
   * and shared with agents."
   */
  private async onStartLive(): Promise<void> {
    const device = this.selectedDeviceId;
    if (!device) return;
    try {
      await this.releaseEndedLiveRecording();
      const list = await this.ctx.ws.send("rec.list", {});
      this.applyRecList(list);
      const existing = pickRecordingToAttach(list.recordings, device);

      let recId: number;
      let rateHz: number;
      let channels: readonly RecChannel[];
      if (existing) {
        recId = existing.rec;
        rateHz = existing.rate_hz;
        channels = existing.channels;
      } else {
        const enabled = this.channelState.filter((c) => c.enabled);
        const analog = enabled.every((c) => isAnalogControl(c.control)) && enabled.length > 0;
        const cfg = buildAcqConfig({
          rateHz: this.currentRateHz(),
          samples: 0,
          enabledChannels: enabled.map((c) => c.control.channel),
          trigger: { enabled: false, channel: 0, slope: "rising", level: 0 },
          rangesV: analog ? enabled.map((c) => c.rangeV) : undefined,
        });
        const started = await this.ctx.ws.send("rec.start", { device, cfg });
        recId = started.rec;
        rateHz = started.cfg.rate_hz;
        const freshList = await this.ctx.ws.send("rec.list", {});
        this.applyRecList(freshList);
        channels = freshList.recordings.find((r) => r.rec === recId)?.channels ?? [];
      }

      this.liveRecId = recId;
      this.goneRecId = null;
      this.liveRecStartedMs = this.liveRecordings.find((r) => r.rec === recId)?.started_ms ?? null;
      this.liveFrameHeadSeconds = 0;
      // `pickRecordingToAttach` is an `Array.find`, so "nothing to attach to" is
      // `undefined`, not `null`: `existing === null` was false either way and
      // the tab never treated a recording as its own, so B-68's cleanup never
      // ran. Found by tracing the client's own ws traffic during the start/stop
      // run - `rec.stop` went out and `rec.delete` never did.
      this.liveRecStartedHere = startedItsOwnRecording(existing);
      this.liveRateHz = rateHz;
      this.liveChannels = channels;
      this.liveViewState = initialLiveViewState();
      this.liveViewPending = true;
      this.liveViewAsked = true; // by `rec.view` below
      this.fixedFramesDue = 0;
      this.liveSnapshotCapture = null;
      this.renderSnapshotSection();
      this.renderSearchExamples();
      this.resetDecodeResults();
      this.renderDecodeRoles();
      this.mountRenderer();

      const view = await this.ctx.ws.send("rec.view", {
        rec: recId,
        follow_s: followWindowSeconds(this.currentFollowWindowSeconds()),
        columns: columnsForWidth(this.plotPixelWidth()),
        fps: 30,
      });
      this.liveViewId = view.view;
      this.startLiveListPolling();
      this.renderRunStopButtons();
      this.renderLiveStatus();
    } catch {
      // Surfaced centrally via ws.errors.
    }
  }

  /**
   * The previous Live run's recording, still on screen after it ended —
   * stopped by the user (`onStopLive` keeps it to look through) or on its
   * own (its device left the bus, or stalled). Starting again is the user
   * moving on: close its view, and delete it if this tab started it and
   * nothing was taken from it. A Live run used to leave its recording behind
   * for ever: 49 of them, 32 MB of the 256 MB budget, after ~70 start/stops
   * (B-68). Having taken a snapshot means the recording was worth keeping,
   * and one this tab merely attached to belongs to whoever started it.
   */
  private async releaseEndedLiveRecording(): Promise<void> {
    const rec = this.liveRecId;
    if (rec === null) return;
    const fresh = await this.ctx.ws.send("rec.list", {});
    if (recordingIsGone(fresh.recordings, rec, this.liveRecStartedMs)) this.applyRecList(fresh);
    if (this.liveRecId === null) return;
    if (fresh.recordings.some((r) => r.rec === rec && r.state === "recording")) return;
    if (this.liveViewId !== null) {
      const view = this.liveViewId;
      this.liveViewId = null;
      try {
        await this.ctx.ws.send("rec.view.close", { view });
      } catch {
        /* the view went with its recording */
      }
    }
    if (this.liveRecStartedHere && this.liveSnapshotCapture === null) {
      try {
        await this.ctx.ws.send("rec.delete", { rec });
      } catch {
        // Already gone, or held by something else: leave it listed.
      }
    }
    this.forgetLiveRecording();
  }

  private forgetLiveRecording(): void {
    this.liveRecStartedHere = false;
    this.liveRecId = null;
    this.liveRecStartedMs = null;
    this.updateLiveListPolling();
  }

  /**
   * Stop ends the recording but keeps it on screen: stopping is how a user
   * says "that's the sequence, now let me look at it", and deleting the
   * history there threw away exactly what they had just recorded. The view
   * stays open so zoom, pan, Snapshot, Decode and search all keep working on
   * it. The B-68 cleanup (no recording left behind per start/stop) moves to
   * the next Start, in `releaseEndedLiveRecording`.
   */
  private async onStopLive(): Promise<void> {
    // The running recording first: with a stopped one still on screen, an
    // agent's running recording on the same device is the one Stop is for.
    const rec = this.liveRecordingOnDevice()?.rec ?? this.liveRecId ?? null;
    if (rec !== null) {
      try {
        await this.ctx.ws.send("rec.stop", { rec });
      } catch {
        // Surfaced via ws.errors.
      }
      if (rec === this.liveRecId) await this.freezeStoppedLiveView();
    }
    this.renderRunStopButtons();
    this.renderLiveStatus();
  }

  /**
   * A stopped recording no longer grows, so a follow view of it would only
   * resend the same frame at 30 fps. Pin the view to what was on screen at
   * the moment of Stop; zooming and panning then fetch from the history.
   */
  private async freezeStoppedLiveView(): Promise<void> {
    try {
      this.applyRecList(await this.ctx.ws.send("rec.list", {}));
    } catch {
      // The next poll refreshes it.
    }
    if (!this.liveViewState.following) return;
    const range = this.computeVisibleRange();
    if (range === null) return;
    this.viewportDebouncer.cancel();
    this.setLiveViewState(pauseAtViewport(range.t0, range.t1));
    // Stopped from Single: the plot shows the capture, not this recording.
    if (this.mode !== "live") return;
    this.renderer?.setViewport(range.t0, range.t1);
    this.showViewRange(range.t0, range.t1);
    this.flushViewUpdate();
  }

  private startLiveListPolling(): void {
    this.stopLiveListPolling();
    this.liveListTimer = setInterval(() => void this.refreshLiveList(), 1000);
  }

  /** Polls while Live shows the list, which other clients change too, or while this tab has a recording open. */
  private updateLiveListPolling(): void {
    if (this.mode === "live" || this.liveRecId !== null) this.startLiveListPolling();
    else this.stopLiveListPolling();
  }

  private stopLiveListPolling(): void {
    if (this.liveListTimer !== null) {
      clearInterval(this.liveListTimer);
      this.liveListTimer = null;
    }
  }

  private async refreshLiveList(): Promise<void> {
    try {
      const open = this.liveRecId;
      const list = await this.ctx.ws.send("rec.list", {});
      // Asked for before a Start: this list may not have the new recording yet.
      if (open !== this.liveRecId) return;
      this.applyRecList(list);
      // Single mode too: `renderLiveStatus` stops at Live mode, and the
      // device's activity line and Stop button read the same list (B-66).
      this.renderAcqStatus();
      this.renderLiveStatus();
      this.renderTimeLimits();
    } catch {
      // A transient failure just skips this refresh tick; the next one retries.
    }
  }

  private applyRecList(list: RecListResult): void {
    this.liveList = list;
    this.liveRecordings = list.recordings;
    if (this.liveRecId !== null && recordingIsGone(list.recordings, this.liveRecId, this.liveRecStartedMs)) {
      this.goneRecId = this.liveRecId;
      this.liveViewId = null; // it went with its recording
      this.viewportDebouncer.cancel();
      this.liveViewPending = false;
      this.decodeActive = false; // the last result stays with the trace
      this.forgetLiveRecording();
      this.renderCoverage();
      this.renderRunStopButtons();
      this.renderLiveStatus();
    }
    this.renderStoredRecordings();
  }

  /**
   * Every recording the server keeps, of any device and from any client. A
   * page that was reloaded no longer knows which it started, so a stopped one
   * used to hold its share of the memory with no way to delete it here.
   */
  private renderStoredRecordings(): void {
    const list = this.liveList;
    this.storedSectionEl.hidden = this.mode !== "live" || list === null;
    if (list === null || this.storedSectionEl.hidden) return;
    setText(
      this.storedMemoryEl,
      list.recordings.length === 0 ? "None." : `${formatBytes(list.used_bytes)} of ${list.budget_mb} MB used.`,
    );
    // The list is polled every second. Rows are kept and changed in place, so
    // neither the keyboard focus nor a click ever meets a button just replaced.
    const present = new Set(list.recordings.map((r) => r.rec));
    for (const [rec, row] of this.storedRows) {
      if (present.has(rec)) continue;
      const hadFocus = row.el.contains(document.activeElement);
      row.el.remove();
      this.storedRows.delete(rec);
      if (hadFocus) this.storedTitleEl.focus();
    }
    for (const recording of list.recordings) {
      let row = this.storedRows.get(recording.rec);
      if (!row) {
        row = this.buildStoredRecordingRow(recording.rec);
        this.storedRows.set(recording.rec, row);
        this.storedRecordingsEl.appendChild(row.el);
      }
      const armed = this.deleteArmed?.rec === recording.rec;
      const onScreen = recording.rec === this.liveRecId;
      const device = this.devices.find((d) => d.id === recording.device)?.label ?? recording.device;
      setText(row.line, storedRecordingLine(recording));
      setText(row.device, `${device}: ${recording.channels.map((c) => c.name).join(", ")}`);
      row.shown.hidden = !onScreen;
      row.button.hidden = onScreen || recording.state === "recording";
      setText(row.button, armed ? "Delete for everyone?" : "Delete");
      row.button.classList.toggle("text-awic-danger", armed);
      row.button.setAttribute("aria-label", `${row.button.textContent} Recording ${recording.rec} of ${device}`);
    }
  }

  private buildStoredRecordingRow(rec: number): StoredRecordingRow {
    const el = document.createElement("div");
    el.className = "flex items-center gap-2 text-xs";
    const text = document.createElement("div");
    text.className = "min-w-0 flex-1";
    const line = document.createElement("div");
    const device = document.createElement("div");
    device.className = `${HINT} break-words`;
    text.append(line, device);
    const shown = document.createElement("em");
    shown.className = `${HINT} shrink-0`;
    shown.textContent = "on screen";
    const button = document.createElement("button");
    button.type = "button";
    button.className = `${BUTTON_BASE} ${BUTTON_NEUTRAL} shrink-0 text-xs`;
    // Enter held down repeats its click, which would confirm by itself.
    button.addEventListener("keydown", (e) => {
      if (e.repeat) e.preventDefault();
    });
    button.addEventListener("click", () => void this.onDeleteRecordingClick(rec));
    el.append(text, shown, button);
    return { el, line, device, shown, button };
  }

  /** Deleting cannot be undone and is for every client, so it takes a second, separate click within a few seconds. */
  private async onDeleteRecordingClick(rec: number): Promise<void> {
    const action = deleteClickAction(this.deleteArmed, rec, performance.now());
    if (action === "ignore") return;
    this.disarmDelete();
    if (action === "arm") {
      this.deleteArmed = {
        rec,
        atMs: performance.now(),
        timer: setTimeout(() => {
          this.disarmDelete();
          this.storedStatusEl.textContent = "";
          this.renderStoredRecordings();
        }, DELETE_CONFIRM_MS),
      };
      this.storedStatusEl.textContent = `Click again to delete recording ${rec}. Other tabs or agents may be using it.`;
      this.renderStoredRecordings();
      return;
    }
    try {
      await this.ctx.ws.send("rec.delete", { rec }, { quiet: true });
      this.storedStatusEl.textContent = `Recording ${rec} deleted.`;
    } catch (err) {
      this.storedStatusEl.textContent = `Recording ${rec} was not deleted: ${err instanceof Error ? err.message : String(err)}`;
    }
    await this.refreshLiveList();
  }

  private disarmDelete(): void {
    if (this.deleteArmed) clearTimeout(this.deleteArmed.timer);
    this.deleteArmed = null;
  }

  /** The examples above the pattern box name a channel that can be searched, in the form its kind takes. */
  private renderSearchExamples(): void {
    const recorded = this.liveRecId !== null ? this.liveChannels[0] : undefined;
    const control = recorded ? controlFromRecChannel(recorded) : this.schema.channels[0];
    this.searchExamplesEl.replaceChildren();
    if (!control) return;
    const [first, second] = patternExamples(control.label, isAnalogControl(control)).map((text) => {
      const code = document.createElement("code");
      code.textContent = text;
      return code;
    });
    this.searchExamplesEl.append("For example ", first!, " or ", second!, ".");
  }

  /** Toolbar status text (SPEC §5.5: "the toolbar shows the retained span and the memory in use") plus the Follow button's visibility. */
  private renderLiveStatus(): void {
    if (this.mode !== "live") return;
    const summary = this.liveRecId !== null ? this.liveRecordings.find((r) => r.rec === this.liveRecId) : undefined;
    this.recStatusEl.textContent =
      summary && this.liveList
        ? formatRecordingStatus(summary, this.liveList)
        : this.goneRecId !== null
          ? goneRecordingStatus(this.goneRecId)
          : NO_RECORDING_STATUS;
    this.recStatusEl.title = this.recStatusEl.textContent;
    this.renderAcqStatus();
    this.renderLiveButtons();
  }

  /** Follow and Snapshot are always on the toolbar; whether they can be used is their disabled state, and why not is their tooltip. */
  private renderLiveButtons(): void {
    const live = this.mode === "live";
    const watching = live && this.liveViewId !== null;
    const summary = this.liveRecordings.find((r) => r.rec === this.liveRecId);
    const ended = summary !== undefined && summary.state !== "recording";
    this.followButtonEl.disabled = !watching || ended || this.liveViewState.following;
    this.followButtonEl.title = !live
      ? "Live mode only"
      : !watching
        ? "Start a Live recording first"
        : ended
          ? "The recording has ended — zoom and pan to look through it"
          : this.liveViewState.following
          ? "Already following the newest data"
          : "Go back to following the newest data";
    this.snapshotButtonEl.disabled = !watching;
    this.snapshotButtonEl.title = !live
      ? "Live mode only"
      : !watching
        ? "Start a Live recording first"
        : "Keep the visible range as a capture to measure or export";
  }

  private onFollowClick(): void {
    if (this.liveViewId === null) return;
    this.viewportDebouncer.cancel();
    this.setLiveViewState(resumeFollowing());
    this.renderLiveStatus();
    this.flushViewUpdate();
  }

  /** Every user-driven change of the Live view goes through here, so the frame filter knows when it changed. */
  private setLiveViewState(next: LiveViewState): void {
    if (next.following !== this.liveViewState.following) this.liveViewChangedAt = performance.now();
    this.liveViewState = next;
    this.liveViewPending = true;
    this.liveViewAsked = false;
    this.renderCoverage();
  }

  /**
   * A `rec.view.update` that failed: a refusal from the server is already on
   * the error banner, but a dropped connection or a timeout is not, so say
   * it on the status line. The frame filter sends it again.
   */
  private onViewUpdateFailed(): void {
    this.liveViewPending = false;
    this.renderCoverage();
    this.recStatusEl.textContent = "could not change the view — retrying";
    this.recStatusEl.title = this.recStatusEl.textContent;
    void this.refreshLiveList(); // perhaps its recording is gone
  }

  /** Sends `rec.view.update` for the current (following or fixed) state — the debounced target for pan/zoom/resize, and also called immediately for a deliberate action (Follow, a search-result click). */
  private flushViewUpdate(): void {
    const view = this.liveViewId;
    if (view === null) return;
    const columns = columnsForWidth(this.plotPixelWidth());
    this.liveViewPending = true;
    this.liveViewAsked = true;
    this.renderCoverage();
    if (this.liveViewState.following) {
      this.ctx.ws
        .send("rec.view.update", { view, follow_s: followWindowSeconds(this.currentFollowWindowSeconds()), columns })
        .catch(() => this.onViewUpdateFailed());
    } else if (this.liveViewState.t0 !== null && this.liveViewState.t1 !== null) {
      this.fixedFramesDue += 1;
      this.ctx.ws
        .send("rec.view.update", { view, t0_s: this.liveViewState.t0, t1_s: this.liveViewState.t1, columns })
        .catch(() => {
          this.fixedFramesDue = Math.max(0, this.fixedFramesDue - 1);
          this.onViewUpdateFailed();
        });
    }
  }

  /** The visible range Live mode's Snapshot should capture — exact while paused, approximated from the recording's current head while following. */
  private computeVisibleRange(): { t0: number; t1: number } | null {
    if (!this.liveViewState.following) {
      return this.liveViewState.t0 !== null && this.liveViewState.t1 !== null
        ? { t0: this.liveViewState.t0, t1: this.liveViewState.t1 }
        : null;
    }
    const summary = this.liveRecId !== null ? this.liveRecordings.find((r) => r.rec === this.liveRecId) : undefined;
    if (!summary) return null;
    const t1 = headSeconds(summary);
    const window = followWindowSeconds(this.currentFollowWindowSeconds());
    const t0 = Math.max(summary.first_sample / Math.max(summary.rate_hz, 1), t1 - window);
    return { t0, t1 };
  }

  /**
   * Opens the server-rendered view of the current capture in a new tab
   * (SPEC §5.6). A tab rather than an inline panel: the point of this menu
   * is to get a picture *out* — to save, to paste into an issue, to show
   * someone — and the live traces are already on screen behind it.
   */
  private onImageClick(kind: ImageKind): void {
    const capture = this.currentImageCapture();
    const channels = this.imageChannelsFor(kind);
    if (imageUnavailableReason(capture, kind, channels) !== null) return;
    const url = this.ctx.backend.resourceUrl(imageViewUrl({ capture: capture as string, kind, channels }));
    if (url) window.open(url, "_blank", "noopener");
    this.analyzePopover?.close();
  }

  /**
   * The capture to draw: Single mode's own handle, or in Live mode the
   * snapshot the user already took — a still-growing recording has no one
   * finite handle to draw.
   */
  private currentImageCapture(): string | null {
    return this.mode === "single" ? this.singleCapture() : this.liveSnapshotCapture;
  }

  private captureIsOfSelectedDevice(): boolean {
    return this.captureDevice === this.selectedDeviceId;
  }

  /** Single mode's capture, once it has ended and if it is the selected device's. */
  private singleCapture(): string | null {
    return this.captureIsOfSelectedDevice() ? finishedCapture(this.acqState) : null;
  }

  /** Why `singleCapture` has nothing to offer. */
  private noCaptureReason(): string {
    return this.captureIsOfSelectedDevice() && this.acqState.captureHandle !== null
      ? "Wait for the capture to end"
      : "Run a capture first: there is nothing here yet";
  }

  /** Hardware channel numbers (D4 is 4, CH1 is 0), as the server's render takes them. */
  private imageChannelsFor(kind: ImageKind): number[] {
    if (!isSingleChannel(kind)) return [];
    const channel = Number.parseInt(this.imageChannelEl.value, 10);
    return Number.isInteger(channel) ? [channel] : [];
  }

  /**
   * Keeps the menu in step with the capture and its channels. What a disabled
   * control gives as its reason is its `title`, because a control that refuses
   * without saying why gets clicked again.
   */
  private refreshImageControls(): void {
    this.refreshMeasureButtons();
    const enabled = this.channelState.filter((c) => c.enabled);
    const wanted = enabled.map((c) => ({ channel: c.control.channel, label: c.control.label }));
    const current = this.imageChannelEl.value;
    const offered = Array.from(this.imageChannelEl.options, (o) => o.value).join(",");
    if (offered !== wanted.map((w) => String(w.channel)).join(",")) {
      this.imageChannelEl.replaceChildren(
        ...wanted.map(({ channel, label }) => {
          const option = document.createElement("option");
          option.value = String(channel);
          option.textContent = label;
          return option;
        }),
      );
      if (wanted.some((w) => String(w.channel) === current)) this.imageChannelEl.value = current;
    }
    this.analyzeChannelRowEl.hidden = wanted.length <= 1;

    const capture = this.currentImageCapture();
    const menuReason =
      this.ctx.backend.resourceUrl("/") === null
        ? "These views are drawn by an AWIC server, and the demo has none."
        : capture
          ? null
          : this.mode === "single"
            ? this.noCaptureReason()
            : "Take a snapshot first: there is nothing here yet";
    this.analyzeButtonEl.disabled = menuReason !== null;
    this.analyzeButtonEl.title = menuReason ?? "Views of this capture, each opens in a new tab";
    if (menuReason !== null) this.analyzePopover?.close();

    for (const button of this.analyzePanelEl.querySelectorAll<HTMLButtonElement>("[data-image-kind]")) {
      const kind = button.dataset.imageKind as ImageKind;
      const reason = imageUnavailableReason(capture, kind, this.imageChannelsFor(kind));
      button.disabled = reason !== null;
      button.title = reason ?? "Opens in a new tab";
    }
  }

  private async onSnapshotClick(): Promise<void> {
    const rec = this.liveRecId;
    const range = this.computeVisibleRange();
    if (rec === null || !range) return;
    try {
      const result = await this.ctx.ws.send("rec.snapshot", { rec, t0_s: range.t0, t1_s: range.t1 }, { timeoutMs: LONG_REQUEST_MS });
      this.liveSnapshotCapture = result.capture;
      this.captureInfos.set(result.capture, {
        capture: result.capture,
        takenAtMs: Date.now(),
        rateHz: this.liveRateHz,
        samples: snapshotSampleCount(range, this.liveRateHz, this.liveRecordings.find((r) => r.rec === rec)),
        source: "snapshot",
      });
      this.refreshImageControls();
      this.renderMeasurements();
      this.snapshotStatusEl.textContent = `Captured ${formatSiDuration(range.t0)} – ${formatSiDuration(range.t1)}.`;
      this.renderSnapshotSection();
    } catch {
      // Surfaced via ws.errors.
    }
  }

  /** Populates the side panel's Snapshot section with a "Measure" control per live channel, reusing the same `capture.measure` UI Single mode uses (SPEC §5.5). */
  private renderSnapshotSection(): void {
    this.snapshotChannelsEl.replaceChildren();
    if (this.liveSnapshotCapture === null) {
      this.snapshotStatusEl.textContent = "Click Snapshot to capture the visible range.";
    }
    for (const channel of this.liveChannels) {
      const row = document.createElement("div");
      row.className = "flex items-center gap-2 py-0.5";
      const label = document.createElement("span");
      label.className = "min-w-12 font-semibold";
      label.textContent = channel.name;
      row.appendChild(label);
      const kind = channel.name.startsWith("D") ? "digital" : "analog";
      const measure = this.buildMeasureControl(
        channel.channel,
        channel.name,
        kind,
        () => this.liveSnapshotCapture,
        () => channel.calibration.scale,
      );
      row.appendChild(measure);
      this.snapshotChannelsEl.appendChild(row);
    }
    this.refreshMeasureButtons();
  }

  // ---------------------------------------------------------------------
  // Pattern search & wait (SPEC §2.9, §5.5)
  // ---------------------------------------------------------------------

  private async onSearchClick(): Promise<void> {
    const rec = this.liveRecId;
    const pattern = this.searchPatternEl.value.trim();
    this.searchErrorEl.textContent = "";
    if (rec === null || !pattern) return;
    const request = ++this.searchRequest;
    try {
      const result = await this.ctx.ws.send("rec.search", { rec, pattern }, { quiet: true });
      if (request !== this.searchRequest) return;
      this.renderSearchOutcome(searchOutcomeFromResult(result));
    } catch (err) {
      if (request !== this.searchRequest) return;
      const outcome = searchOutcomeFromError(err);
      // Shown inline, exactly as the server worded it (SPEC §2.9.1: "an
      // agent should be able to fix its own pattern from the message
      // alone" — true for a person reading it too).
      this.searchErrorEl.textContent = outcome.message;
      this.searchResultsEl.replaceChildren();
    }
  }

  private renderSearchOutcome(outcome: SearchOutcome): void {
    this.searchResultsEl.replaceChildren();
    if (outcome.status === "error") {
      this.searchErrorEl.textContent = outcome.message;
      return;
    }
    const summary = document.createElement("p");
    summary.className = HINT;
    summary.textContent = searchResultSummary(outcome);
    this.searchResultsEl.appendChild(summary);
    for (const match of outcome.matches) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = `${BUTTON_BASE} ${BUTTON_NEUTRAL} block w-full text-left`;
      button.textContent = formatMatchTimestamp(match);
      button.addEventListener("click", () => this.centerViewOn(match.t_s));
      this.searchResultsEl.appendChild(button);
    }
  }

  /**
   * A clicked match centers the (paused) view on it (SPEC §5.5: "clickable
   * timestamps that jump the view"), at the zoom the user is at, or at the
   * follow window if that is narrower: from a view of the whole recording a
   * jump would otherwise show nothing new.
   * `renderer.setViewport()` runs immediately, before the new range's real
   * data has round-tripped through `rec.view.update` — the same "pan first,
   * data catches up next frame" order the renderer's own drag/zoom already
   * uses — so a click visibly jumps the plot at once rather than appearing
   * to do nothing until the next view frame happens to arrive.
   */
  private centerViewOn(tSeconds: number, frameSeconds = 0): void {
    const window = frameSpanSeconds(frameSeconds, jumpSpanSeconds(this.liveViewState, followWindowSeconds(this.currentFollowWindowSeconds())));
    const t0 = tSeconds - window / 2;
    const t1 = tSeconds + window / 2;
    this.setLiveViewState(pauseAtViewport(t0, t1));
    this.renderer?.setViewport(t0, t1);
    this.showViewRange(t0, t1);
    this.renderLiveStatus();
    this.flushViewUpdate();
  }

  private async onWaitClick(): Promise<void> {
    const rec = this.liveRecId;
    const pattern = this.searchPatternEl.value.trim();
    if (rec === null || !pattern) return;
    const timeoutSeconds = Number(this.waitTimeoutEl.value) || 10;
    const timeoutMs = Math.min(600_000, Math.max(1, Math.round(timeoutSeconds * 1000)));
    const request = ++this.waitRequest;
    this.waitStatusEl.textContent = formatWaitOutcome({ status: "waiting" });
    try {
      // A margin over the server's own timeout so the client never gives up
      // first and misreports a legitimate resolution as a client timeout.
      const result = await this.ctx.ws.send("rec.wait", { rec, pattern, timeout_ms: timeoutMs }, {
        timeoutMs: timeoutMs + 2000,
        quiet: true,
      });
      if (request !== this.waitRequest) return;
      this.waitStatusEl.textContent = formatWaitOutcome(waitOutcomeFromResult(result));
    } catch (err) {
      if (request !== this.waitRequest) return;
      this.waitStatusEl.textContent = formatWaitOutcome(waitOutcomeFromError(err));
    }
  }

  // ---------------------------------------------------------------------
  // Cursors & viewport (SPEC §5: two time cursors showing Δt and 1/Δt)
  // ---------------------------------------------------------------------

  private renderCursorLines(): void {
    this.cursorOverlay.render([cursorTime(this.cursorAEl.value), cursorTime(this.cursorBEl.value)], this.viewRange);
  }

  private renderCursorReadout(): void {
    const a = cursorTime(this.cursorAEl.value);
    const b = cursorTime(this.cursorBEl.value);
    this.renderCursorLines();
    if (a === null || b === null) {
      this.cursorReadoutEl.textContent = "Set both cursors to see the time between them.";
      return;
    }
    const readout = cursorReadout({ a, b });
    this.cursorReadoutEl.textContent =
      readout.frequencyHz === null
        ? `Δt = ${formatSiDuration(readout.deltaSeconds)}`
        : `Δt = ${formatSiDuration(readout.deltaSeconds)}, 1/Δt = ${formatSiFrequency(readout.frequencyHz)}`;
  }

  // ---------------------------------------------------------------------
  // Measurements (SPEC §5.4) — server-side only, on a full-resolution
  // capture; the browser never computes a measurement itself.
  // ---------------------------------------------------------------------

  private buildMeasureControl(
    channel: number,
    label: string,
    kind: "analog" | "digital",
    getCapture: () => string | null,
    getResolutionV: () => number | undefined = () => undefined,
  ): HTMLElement {
    const wrapper = document.createElement("span");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "rounded border border-awic-border bg-awic-bg-raised px-2 py-0.5 text-xs hover:bg-awic-bg disabled:cursor-not-allowed disabled:opacity-60";
    button.textContent = "Measure";
    button.dataset.measure = "";
    button.addEventListener("click", () => {
      const capture = getCapture();
      if (!capture) return;
      const kinds = kind === "analog" ? ANALOG_MEASUREMENT_KINDS : DIGITAL_MEASUREMENT_KINDS;
      const resolution = kind === "analog" ? getResolutionV() : undefined;
      const request = {
        capture,
        channel,
        label,
        kinds,
        ...(resolution !== undefined ? { resolutionV: Math.abs(resolution) } : {}),
      };

      // Show a pending row immediately, then replace it once the server
      // responds — the request is genuinely asynchronous, and a stale
      // "measuring…" row must never be mistaken for a real answer.
      const pending: MeasurementStatus = { status: "pending", request };
      this.measurementStatuses = addMeasurementStatus(this.measurementStatuses, pending);
      this.renderMeasurements();
      if (this.sidePanelEl.hidden) this.sidePanelEl.hidden = false;

      void requestMeasurement((params) => this.ctx.ws.send("capture.measure", params), request).then(
        (resolved) => {
          this.measurementStatuses = this.measurementStatuses.map((s) => (s === pending ? resolved : s));
          this.renderMeasurements();
        },
      );
    });
    wrapper.appendChild(button);
    return wrapper;
  }

  /** Measure needs a finished capture to work on; until there is one it is disabled and its tooltip says what to do first. */
  private refreshMeasureButtons(): void {
    const update = (container: HTMLElement, capture: string | null, reason: string): void => {
      for (const button of container.querySelectorAll<HTMLButtonElement>("button[data-measure]")) {
        button.disabled = capture === null;
        button.title = capture === null ? reason : "";
      }
    };
    update(this.channelsEl, this.singleCapture(), this.noCaptureReason());
    update(this.snapshotChannelsEl, this.liveSnapshotCapture, "Click Snapshot first: a recording is measured on a snapshot of it");
  }

  /** Keeps capture details only for captures that still have results, or may get some (the ones on screen). */
  private pruneCaptureInfos(): void {
    const keep = new Set(this.measurementStatuses.map((s) => s.request.capture));
    for (const capture of [this.acqState.captureHandle, this.liveSnapshotCapture]) if (capture) keep.add(capture);
    for (const capture of [...this.captureInfos.keys()]) if (!keep.has(capture)) this.captureInfos.delete(capture);
  }

  /**
   * One block per capture, newest first, each headed with when it was taken,
   * its rate and its length. Results from a capture that is no longer the one
   * on screen stay readable but are dimmed and marked, so an old value is
   * never taken for a current one.
   */
  private renderMeasurements(): void {
    const current = this.currentImageCapture();
    this.measurementsCurrentCapture = current;
    this.measurementsEl.replaceChildren();
    if (this.measurementStatuses.length === 0) {
      const hint = document.createElement("p");
      hint.className = HINT;
      hint.textContent = "No measurement yet. Use Measure next to a channel under Channels & ranges (or under Snapshot in Live mode).";
      this.measurementsEl.appendChild(hint);
      return;
    }
    const clear = document.createElement("button");
    clear.type = "button";
    clear.className = "mb-2 rounded border border-awic-border bg-awic-bg-raised px-2 py-0.5 text-xs hover:bg-awic-bg";
    clear.textContent = "Clear";
    clear.addEventListener("click", () => {
      this.measurementStatuses = [];
      this.renderMeasurements();
    });
    this.measurementsEl.appendChild(clear);

    this.pruneCaptureInfos();
    for (const block of measurementBlocks(this.measurementStatuses, (c) => this.captureInfos.get(c)?.takenAtMs)) {
      const stale = block.capture !== current;
      const section = document.createElement("div");
      section.className = `mb-3 ${stale ? "opacity-60" : ""}`;
      section.dataset.capture = block.capture;
      const heading = document.createElement("div");
      heading.className = "flex items-baseline justify-between gap-2 border-b border-awic-border pb-0.5 text-xs font-semibold";
      const title = document.createElement("span");
      title.className = "truncate";
      title.textContent = captureHeader(this.captureInfos.get(block.capture));
      title.title = title.textContent;
      heading.appendChild(title);
      if (stale) {
        const badge = document.createElement("span");
        badge.className = "flex-none font-normal text-awic-fg-muted";
        badge.textContent = "previous capture";
        heading.appendChild(badge);
      }
      section.appendChild(heading);

      const table = document.createElement("table");
      table.className = "w-full border-collapse text-sm";
      const header = document.createElement("tr");
      header.innerHTML = '<th class="p-1 text-left">Channel</th><th class="p-1 text-left">Kind</th><th class="p-1 text-left">Value</th>';
      table.appendChild(header);
      for (const status of block.statuses) {
        for (const measurementRow of measurementRows(status)) {
          const row = document.createElement("tr");
          const channelCell = document.createElement("td");
          channelCell.className = "p-1";
          channelCell.textContent = measurementRow.label;
          const kindCell = document.createElement("td");
          kindCell.className = "p-1";
          kindCell.textContent = measurementRow.kind;
          const valueCell = document.createElement("td");
          valueCell.className = "p-1 tabular-nums";
          valueCell.textContent = measurementRow.text;
          row.append(channelCell, kindCell, valueCell);
          table.appendChild(row);
        }
      }
      section.appendChild(table);
      this.measurementsEl.appendChild(section);
    }
  }

  // ---------------------------------------------------------------------
  // Decode (SPEC §6, §11.3, T21): capture.decode (Single) / rec.decode
  // (Live), annotation lanes on the renderer, and the frame list.
  // ---------------------------------------------------------------------

  private renderDecodeDecoderOptions(): void {
    const previous = this.decodeDecoderEl.value;
    this.decodeDecoderEl.replaceChildren();
    for (const decoder of this.decoders) {
      const option = document.createElement("option");
      option.value = decoder.id;
      option.textContent = decoder.name;
      this.decodeDecoderEl.appendChild(option);
    }
    const stillPresent = this.decoders.some((d) => d.id === previous);
    this.decodeDecoderEl.value = stillPresent ? previous : (this.decoders[0]?.id ?? "");
    // The list is fetched again on every visit to the tab and every reconnect.
    // The same decoder keeps what was set up for it: this used to clear the
    // channels and options each time.
    if (stillPresent) {
      this.renderDecodeRoles();
      this.renderDecodeOptions();
    } else {
      this.onDecodeDecoderChanged();
    }
  }

  private currentDecoderInfo(): DecoderInfo | null {
    return this.decoders.find((d) => d.id === this.decodeDecoderEl.value) ?? null;
  }

  /** Digital channels available to bind a decoder role to, for the mode currently active — the recording's own channel list in Live mode (SPEC §5.5: it may not match the device's full capability once attached to an existing recording), the device's digital capability otherwise. */
  /**
   * The channels a decoder role can be bound to.
   *
   * Analog channels belong here as much as digital ones: the server cuts a
   * waveform at a threshold and decodes it (SPEC §6.3), which is how CAN on
   * the scope is decoded over MCP. Listing only `D*` left the role selector on
   * an analog device with nothing in it but "—", so the Graph tab could not
   * reach a decode it was perfectly able to run (B-56).
   */
  private decodeAvailableChannels(): readonly { readonly channel: number; readonly label: string }[] {
    if (this.mode === "live") {
      return this.liveChannels.map((c) => ({ channel: c.channel, label: c.name }));
    }
    return this.channelState.map((c) => ({ channel: c.control.channel, label: c.control.label }));
  }

  /** The analog channels among them — the only ones a `minus` line can name (SPEC §6.3). */
  private decodeAnalogChannels(): readonly { readonly channel: number; readonly label: string }[] {
    if (this.mode === "live") {
      return this.liveChannels
        .filter((c) => !c.name.startsWith("D"))
        .map((c) => ({ channel: c.channel, label: c.name }));
    }
    return this.channelState
      .filter((c) => isAnalogControl(c.control))
      .map((c) => ({ channel: c.control.channel, label: c.control.label }));
  }

  private onDecodeDecoderChanged(): void {
    const decoder = this.currentDecoderInfo();
    this.decodeRoleBindings = new Map();
    this.decodeRoleMinus = new Map();
    this.decodeOptionInputs = decoder ? initialOptionInputs(decoder) : new Map();
    // Finding the rate from the line is the better start than a preset: 115200
    // on a 9600 Bd line decodes to nothing but breaks.
    const autoRate = decoder ? autoRateOptionId(decoder.id) : null;
    if (autoRate !== null) this.decodeOptionInputs = new Map(this.decodeOptionInputs).set(autoRate, AUTO_RATE);
    this.renderDecodeRoles();
    this.renderDecodeOptions();
  }

  private renderDecodeRoles(): void {
    this.decodeRolesEl.replaceChildren();
    const decoder = this.currentDecoderInfo();
    if (!decoder) return;
    const channels = this.decodeAvailableChannels();
    const analogChannels = this.decodeAnalogChannels();
    const bindings = offeredBindings(this.decodeRoleBindings, channels);
    const minus = offeredBindings(this.decodeRoleMinus, analogChannels);
    const channelSelect = (
      options: readonly { readonly channel: number; readonly label: string }[],
      selected: number | undefined,
      onPick: (channel: number | undefined) => void,
    ): HTMLSelectElement => {
      const select = document.createElement("select");
      select.className = SELECT;
      const none = document.createElement("option");
      none.value = "";
      none.textContent = "—";
      select.appendChild(none);
      for (const ch of options) {
        const option = document.createElement("option");
        option.value = String(ch.channel);
        option.textContent = ch.label;
        select.appendChild(option);
      }
      select.value = selected !== undefined ? String(selected) : "";
      select.addEventListener("change", () => onPick(select.value === "" ? undefined : Number(select.value)));
      return select;
    };

    for (const role of decoder.channels) {
      const row = document.createElement("label");
      row.className = LABEL;
      const roleName = document.createElement("span");
      roleName.className = "w-10 shrink-0 font-semibold uppercase";
      roleName.textContent = role;
      const select = channelSelect(channels, bindings.get(role), (channel) => {
        const next = new Map(this.decodeRoleBindings);
        if (channel === undefined) next.delete(role);
        else next.set(role, channel);
        this.decodeRoleBindings = next;
      });
      select.dataset.role = role; // e2e hook: pick a role's channel select without a per-row id
      row.append(roleName, select);

      // A differential pair is only a thing on a waveform (SPEC §6.3).
      if (analogChannels.length > 0) {
        const minusName = document.createElement("span");
        minusName.className = "shrink-0";
        minusName.textContent = "−";
        minusName.title = "Optional: decode this role as channel − this channel (CANH − CANL)";
        const minusSelect = channelSelect(analogChannels, minus.get(role), (channel) => {
          const next = new Map(this.decodeRoleMinus);
          if (channel === undefined) next.delete(role);
          else next.set(role, channel);
          this.decodeRoleMinus = next;
        });
        minusSelect.dataset.minusRole = role; // e2e hook
        row.append(minusName, minusSelect);
      }
      this.decodeRolesEl.appendChild(row);
    }

    if (analogChannels.length > 0) this.decodeRolesEl.appendChild(this.analogThresholdRow());
  }

  /**
   * The analog front end's own two settings (SPEC §6.3). They are not in
   * `decode.list`'s options — the server takes them for any decoder on an
   * analog capture and cuts the waveform with them before a decoder sees a bit
   * — so the form carries them itself. Left blank, the server finds the
   * threshold from the signal, which is what it does well.
   */
  private analogThresholdRow(): HTMLElement {
    const row = document.createElement("div");
    row.className = "flex flex-wrap items-center gap-2";
    const field = (
      label: string,
      hint: string,
      current: RawOptionValue | undefined,
      onInput: (value: string) => void,
    ): HTMLLabelElement => {
      const wrapper = document.createElement("label");
      wrapper.className = LABEL;
      wrapper.title = hint;
      const input = document.createElement("input");
      input.type = "number";
      input.step = "1";
      input.placeholder = "auto";
      input.className = NUMBER_INPUT;
      input.value = current === undefined || typeof current === "boolean" ? "" : current;
      input.addEventListener("input", () => onInput(input.value));
      wrapper.append(label, input);
      return wrapper;
    };
    row.append(
      field(
        "threshold (mV) ",
        "Level the waveform is cut at; blank lets the server find it from the signal",
        this.decodeThresholdMv,
        (value) => (this.decodeThresholdMv = value === "" ? undefined : value),
      ),
      field(
        "hysteresis (mV) ",
        "Dead band around the threshold, to keep ringing from reading as edges",
        this.decodeHysteresisMv,
        (value) => (this.decodeHysteresisMv = value === "" ? undefined : value),
      ),
    );
    return row;
  }

  private renderDecodeOptions(): void {
    this.decodeOptionsEl.replaceChildren();
    const decoder = this.currentDecoderInfo();
    if (!decoder) return;
    for (const spec of decoder.options) {
      const row = document.createElement("label");
      row.className = LABEL;
      row.title = spec.description;
      const name = document.createElement("span");
      name.className = "min-w-16 shrink-0"; // grows for `cs_active_high`, which its checkbox covered
      name.textContent = spec.id;
      row.appendChild(name);

      if (spec.type === "bool") {
        const input = document.createElement("input");
        input.type = "checkbox";
        input.checked = Boolean(this.decodeOptionInputs.get(spec.id) ?? spec.default);
        input.addEventListener("change", () => {
          const next = new Map(this.decodeOptionInputs);
          next.set(spec.id, input.checked);
          this.decodeOptionInputs = next;
        });
        row.appendChild(input);
      } else if (spec.type === "enum") {
        const select = document.createElement("select");
        select.className = SELECT;
        for (const value of spec.values) {
          const option = document.createElement("option");
          option.value = value;
          option.textContent = value;
          select.appendChild(option);
        }
        select.value = String(this.decodeOptionInputs.get(spec.id) ?? spec.default);
        select.addEventListener("change", () => {
          const next = new Map(this.decodeOptionInputs);
          next.set(spec.id, select.value);
          this.decodeOptionInputs = next;
        });
        row.appendChild(select);
      } else {
        const input = document.createElement("input");
        input.type = "number";
        input.step = "1";
        if (spec.min !== null && spec.min !== undefined) input.min = String(spec.min);
        if (spec.max !== null && spec.max !== undefined) input.max = String(spec.max);
        input.className = NUMBER_INPUT;
        const raw = this.decodeOptionInputs.get(spec.id);
        const isAuto = raw === AUTO_RATE;
        input.value = isAuto ? String(spec.default) : String(raw ?? spec.default);
        input.disabled = isAuto;
        input.addEventListener("change", () => {
          const next = new Map(this.decodeOptionInputs);
          next.set(spec.id, input.value);
          this.decodeOptionInputs = next;
        });
        row.appendChild(input);
        // UART's baud and CAN's bitrate can be detected from the line itself
        // (SPEC §6.1): a number box cannot take "auto", so it gets its own box.
        if (spec.id === autoRateOptionId(decoder.id)) {
          const autoLabel = document.createElement("label");
          autoLabel.className = LABEL;
          autoLabel.title = "Detect the rate from the line's own pulse widths";
          const auto = document.createElement("input");
          auto.type = "checkbox";
          auto.dataset.autoRate = spec.id;
          auto.checked = isAuto;
          auto.addEventListener("change", () => {
            input.disabled = auto.checked;
            const next = new Map(this.decodeOptionInputs);
            next.set(spec.id, auto.checked ? AUTO_RATE : input.value);
            this.decodeOptionInputs = next;
          });
          autoLabel.append(auto, "auto");
          row.appendChild(autoLabel);
        }
      }
      this.decodeOptionsEl.appendChild(row);
    }
  }

  /**
   * `automatic`: Live decoding again after a pan or zoom. Nobody asked for
   * that one, so if it cannot be done the last result stays.
   */
  private async onDecodeApplyClick(automatic = false): Promise<void> {
    const decoder = this.currentDecoderInfo();
    // One that waits decodes what is on screen when its turn comes.
    if (automatic && (!decoder || this.decodeTurn.hasWaiting)) return;
    // Only what the form shows: after a device change it may still hold a
    // channel, or an analog setting, that this device does not have.
    const analogChannels = this.decodeAnalogChannels();
    const built = decoder && buildDecodeConfig(
      decoder,
      offeredBindings(this.decodeRoleBindings, this.decodeAvailableChannels()),
      this.decodeOptionInputs,
      analogChannels.length > 0
        ? {
            minus: offeredBindings(this.decodeRoleMinus, analogChannels),
            thresholdMv: this.decodeThresholdMv,
            hysteresisMv: this.decodeHysteresisMv,
          }
        : {},
    );
    if (automatic && built?.status !== "valid") return;
    const request = ++this.decodeRequest;
    this.decodeErrorEl.textContent = "";
    if (!automatic) {
      this.decodeNoteEl.textContent = "";
      this.decodeStartHintEl.textContent = "";
    }
    if (!built) return;
    if (built.status === "invalid") {
      this.clearDecodedFrames();
      this.decodeErrorEl.textContent = built.errors.map((e) => e.message).join("; ");
      return;
    }
    const { channels, options } = built.config;

    if (!(await this.decodeTurn.enter())) return;
    try {
      if (request !== this.decodeRequest) return;
      let annotations: readonly DecodedAnnotation[];
      let rateHz: number;
      // Live's view frames and `rec.decode` both count from the recording's
      // own start, so there is nothing to shift there.
      let origin = 0;
      let detectedRate: number | null = null;
      if (this.mode === "single") {
        const capture = this.captureIsOfSelectedDevice() ? this.acqState.captureHandle : null;
        if (!capture) {
          this.decodeErrorEl.textContent = "no capture yet — run Start first";
          return;
        }
        const response = await this.ctx.ws.send("capture.decode", {
          capture,
          decoder: decoder.id,
          channels: [...channels],
          options: [...options],
        }, { quiet: true, timeoutMs: LONG_REQUEST_MS });
        if (request !== this.decodeRequest) return;
        annotations = response.annotations ?? [];
        rateHz = this.effective?.cfg.rate_hz ?? this.currentRateHz();
        origin = this.captureT0Seconds;
        this.renderDecodeNote(decodeStatusLine(response), annotations.length === 0);
        detectedRate = response.detected_baud ?? null;
      } else {
        const rec = this.liveRecId;
        if (rec === null) {
          this.decodeErrorEl.textContent = "no recording yet — run Start first";
          return;
        }
        const range = this.computeVisibleRange();
        const response = await this.ctx.ws.send("rec.decode", {
          rec,
          decoder: decoder.id,
          channels: [...channels],
          options: [...options],
          t0_s: range?.t0,
          t1_s: range?.t1,
        }, { quiet: !this.sidePanelEl.hidden, timeoutMs: LONG_REQUEST_MS }); // hidden, the panel cannot say it
        if (request !== this.decodeRequest) return;
        annotations = response.annotations ?? [];
        rateHz = this.liveRateHz;
        this.renderDecodeNote(decodeStatusLine(response), annotations.length === 0);
        detectedRate = response.detected_baud ?? null;
        this.decodeActive = true;
        this.decodedRange = response.truncated ? null : range;
        // Moved while the first decode ran, which only now makes later ones automatic.
        const now = this.liveViewState.following ? null : this.computeVisibleRange();
        if (range && now && !rangeCovers(range, now)) this.decodeDebouncer.call(undefined);
      }
      const { startsMidFrame, rest } = splitMidFrameWarning(annotations);
      this.decodeStartHintEl.textContent = startsMidFrame
        ? MID_FRAME_HINT
        : decoder.id === "i2c" && looksLikeSwappedI2c(rest)
          ? SWAPPED_I2C_HINT
          : "";
      this.decodeAnnotations = rest;
      this.decodeRan = true;
      this.decodeOriginSeconds = origin;
      this.decodeRate = decodeRateOf(decoder, options, detectedRate);
      this.applyDecodeAnnotationsToRenderer(channels.map((c) => c.channel), rateHz);
      this.renderDecodeFrames(rateHz);
    } catch (err) {
      if (request !== this.decodeRequest) return;
      const message = err instanceof Error ? err.message : String(err);
      if (!automatic) this.clearDecodedFrames();
      this.decodeErrorEl.textContent = automatic ? `The new view could not be decoded: ${message}` : message;
    } finally {
      this.decodeTurn.leave();
    }
  }

  /**
   * What the server had to say about a decode that worked: the recording has
   * ended, the list was cut. Not an error, so not in the error color; when
   * nothing was decoded it is the explanation, and stands out.
   */
  private renderDecodeNote(text: string, nothingDecoded: boolean): void {
    this.decodeNoteEl.textContent = text;
    this.decodeNoteEl.classList.toggle("text-awic-warn", nothingDecoded);
    this.decodeNoteEl.classList.toggle("text-awic-fg-muted", !nothingDecoded);
  }

  /** Redraws whatever the renderer holds for annotations under one lane per distinct bound channel — several roles on the same wire (SPI's CLK also carrying, say, a role reused elsewhere) would otherwise draw the same boxes twice. */
  private applyDecodeAnnotationsToRenderer(channels: readonly number[], rateHz: number): void {
    const distinct = [...new Set(channels)];
    const lanes = distinct.map((channel) =>
      annotationLaneFor(channel, this.decodeAnnotations, rateHz, this.decodeOriginSeconds),
    );
    this.decodeLanes = lanes;
    this.renderer?.setAnnotations(lanes);
  }

  private renderDecodeFrames(rateHz: number): void {
    this.renderDecodeSummary(rateHz);
    this.decodeFramesEl.replaceChildren();
    if (!this.decodeRan) return;
    const rows = decodedFrameRows(this.decodeAnnotations, rateHz, this.decodeOriginSeconds);
    if (rows.length === 0) {
      const hint = document.createElement("p");
      hint.className = HINT;
      hint.textContent = "No frames decoded.";
      this.decodeFramesEl.appendChild(hint);
      return;
    }
    for (const row of rows) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = `${BUTTON_BASE} ${BUTTON_NEUTRAL} block w-full truncate text-left text-xs`;
      button.textContent = `${formatDecodedFrameTimestamp(row)} — ${row.label}`;
      button.title = button.textContent; // the row cuts a long transaction
      button.addEventListener("click", () => this.centerViewOnDecoded(row));
      this.decodeFramesEl.appendChild(button);
    }
  }

  /**
   * Clicking a decoded frame centers the view on it (SPEC T21: "clicking one
   * centers the view on it"), zoomed so that it is whole and its bytes can be
   * read. Live mode reuses `centerViewOn` (pause +
   * `rec.view.update`, same as a pattern-search match); Single mode has no
   * server-side view to update — the whole capture is already client-side —
   * so this just moves the renderer's own viewport.
   */
  private centerViewOnDecoded(row: DecodedFrameRow): void {
    const tSeconds = row.tSeconds + row.durationSeconds / 2;
    if (this.mode === "live") {
      this.centerViewOn(tSeconds, row.durationSeconds);
      return;
    }
    const t0 = Number(this.viewStartEl.value);
    const t1 = Number(this.viewEndEl.value);
    const shown = Number.isFinite(t0) && Number.isFinite(t1) && t1 > t0 ? t1 - t0 : 0.01;
    const span = frameSpanSeconds(row.durationSeconds, shown);
    const newT0 = tSeconds - span / 2;
    const newT1 = tSeconds + span / 2;
    this.renderer?.setViewport(newT0, newT1);
    this.showViewRange(newT0, newT1);
  }

  /**
   * Live mode only (SPEC T21: "Live mode re-decodes the visible range when the
   * view changes"), debounced via `decodeDebouncer`. Not inside a range that
   * is decoded already: clicking one row of 53 and zooming in on it left a
   * list of that one row, and no way on to the next.
   */
  private autoRedecode(): void {
    if (this.mode !== "live" || !this.decodeActive) return;
    const visible = this.computeVisibleRange();
    if (visible && this.decodedRange && rangeCovers(this.decodedRange, visible)) return;
    void this.onDecodeApplyClick(true);
  }

  /**
   * The summary above the frame list: rate, counts and errors, and the data
   * as text or a hex dump. Hidden until something was decoded; the dump only
   * when the frames carried data (UART bytes).
   */
  private renderDecodeSummary(rateHz: number): void {
    this.decodeSampleRateHz = rateHz;
    const decoder = this.currentDecoderInfo();
    const summary = summarizeDecode(this.decodeAnnotations, rateHz);
    const rows = decodedFrameRows(this.decodeAnnotations, rateHz, this.decodeOriginSeconds);
    this.decodeSummaryEl.hidden = !decoder || rows.length === 0;
    if (!decoder || rows.length === 0) return;
    this.decodeSummaryLineEl.textContent = summaryLine(decoder.id, summary, this.decodeRate, rows, rateHz);
    const hasData = summary.bytes > 0;
    this.decodeDumpControlsEl.hidden = !hasData;
    this.decodeDumpEl.hidden = !hasData;
    if (!hasData) return;
    const text = this.decodeDumpMode === "text";
    this.decodeDumpEl.textContent = text ? unitsToText(summary.units) : unitsToHexDump(summary.units);
    // Text wraps like a terminal would; a hex dump keeps its columns.
    this.decodeDumpEl.classList.toggle("whitespace-pre-wrap", text);
    this.decodeDumpEl.classList.toggle("break-all", text);
    this.decodeDumpEl.classList.toggle("whitespace-pre", !text);
    for (const button of this.decodeDumpControlsEl.querySelectorAll<HTMLButtonElement>("button[data-dump]")) {
      const active = button.dataset.dump === this.decodeDumpMode;
      setSegment(button, active, "small");
    }
  }

  /**
   * Copies the dump. `navigator.clipboard` exists only in a secure context,
   * and AWIC is usually opened over plain HTTP from another machine on the
   * bench network, so fall back to selecting the text and `execCommand`.
   */
  private async copyDecodeDump(): Promise<void> {
    const text = this.decodeDumpEl.textContent ?? "";
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return;
      }
    } catch {
      // Fall through to the selection.
    }
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(this.decodeDumpEl);
    selection?.removeAllRanges();
    selection?.addRange(range);
    // Deprecated, but the only copy there is outside a secure context; left
    // selected either way, so Ctrl+C works if it refuses.
    document.execCommand("copy");
  }

  private resetDecodeResults(): void {
    this.decodeRequest += 1; // an answer still on its way is about what was on screen before
    this.decodeActive = false;
    this.decodeErrorEl.textContent = "";
    this.decodeNoteEl.textContent = "";
    this.decodeStartHintEl.textContent = "";
    this.clearDecodedFrames();
  }

  /** Takes the last decode's frames off the list and the plot: under an error they read as its result. */
  private clearDecodedFrames(): void {
    this.decodeRate = null;
    this.decodeAnnotations = [];
    this.decodeRan = false;
    this.decodedRange = null;
    this.decodeLanes = [];
    this.renderer?.setAnnotations([]);
    this.renderDecodeFrames(1);
  }

  // ---------------------------------------------------------------------
  // Static control wiring
  // ---------------------------------------------------------------------

  private wireStaticControls(): void {
    this.deviceSelectEl.addEventListener("change", () => {
      const id = this.deviceSelectEl.value || null;
      this.selectedDeviceInfo =
        this.devices.find((d) => d.id === id) ?? (this.selectedDeviceInfo?.id === id ? this.selectedDeviceInfo : null);
      this.selectedDeviceId = id;
      this.controlsBuiltFrom = controlsFingerprint(this.selectedDeviceId, this.selectedDeviceInfo?.capabilities);
      this.onDeviceChanged();
      // Drops a "not connected" entry the user has just moved away from.
      this.renderDeviceOptions();
    });
    this.modeSingleEl.addEventListener("click", () => this.setMode("single"));
    this.modeLiveEl.addEventListener("click", () => this.setMode("live"));
    this.panelToggleEl.addEventListener("click", () => {
      this.sidePanelEl.hidden = !this.sidePanelEl.hidden;
      if (!this.narrowLayout?.matches) this.sidePanelOpenWide = !this.sidePanelEl.hidden;
    });
    this.rendererSelectEl.addEventListener("change", () => {
      this.rendererId = this.rendererSelectEl.value as RendererId;
      this.mountRenderer();
      this.restorePlot();
    });
    this.rateSelectEl.addEventListener("change", () => this.applyLayout());
    this.captureMsEl.addEventListener("change", () => this.applyLayout());
    this.triggerEnabledEl.addEventListener("change", () => {
      this.triggerForm = { ...this.triggerForm, enabled: this.triggerEnabledEl.checked };
    });
    this.triggerChannelEl.addEventListener("change", () => {
      this.triggerForm = { ...this.triggerForm, channel: Number(this.triggerChannelEl.value) || 0 };
      this.updateDefaultTriggerLevel();
    });
    this.triggerSlopeEl.addEventListener("change", () => {
      this.triggerForm = { ...this.triggerForm, slope: this.triggerSlopeEl.value as Slope };
    });
    this.triggerLevelEl.addEventListener("change", () => {
      // Emptied: back to the level that follows the signal.
      this.triggerLevelSet = this.triggerLevelEl.value.trim() !== "";
      this.triggerForm = { ...this.triggerForm, level: Number(this.triggerLevelEl.value) || 0 };
      this.updateDefaultTriggerLevel();
    });
    this.startButtonEl.addEventListener("click", () => void this.onStartClick());
    this.stopButtonEl.addEventListener("click", () => void this.onStopClick());
    this.followButtonEl.addEventListener("click", () => this.onFollowClick());
    this.snapshotButtonEl.addEventListener("click", () => void this.onSnapshotClick());
    for (const button of this.decodeDumpControlsEl.querySelectorAll<HTMLButtonElement>("button[data-dump]")) {
      button.addEventListener("click", () => {
        this.decodeDumpMode = button.dataset.dump === "hex" ? "hex" : "text";
        this.renderDecodeSummary(this.decodeSampleRateHz);
      });
    }
    this.requireEl("#decode-copy").addEventListener("click", () => void this.copyDecodeDump());
    for (const button of this.analyzePanelEl.querySelectorAll<HTMLButtonElement>("[data-image-kind]")) {
      button.addEventListener("click", () => this.onImageClick(button.dataset.imageKind as ImageKind));
    }
    this.imageChannelEl.addEventListener("change", () => this.refreshImageControls());
    this.searchButtonEl.addEventListener("click", () => void this.onSearchClick());
    this.searchPatternEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing) void this.onSearchClick();
    });
    this.liveWindowInputEl.addEventListener("change", () => {
      // Read when a view opens, and again here for the one that is open.
      if (this.liveViewId !== null && this.liveViewState.following) this.flushViewUpdate();
    });
    this.waitButtonEl.addEventListener("click", () => void this.onWaitClick());
    this.decodeDecoderEl.addEventListener("change", () => this.onDecodeDecoderChanged());
    this.decodeApplyEl.addEventListener("click", () => void this.onDecodeApplyClick());
    this.cursorAEl.addEventListener("input", () => this.renderCursorReadout());
    this.cursorBEl.addEventListener("input", () => this.renderCursorReadout());
    this.viewStartEl.addEventListener("change", () => this.applyViewport());
    this.viewEndEl.addEventListener("change", () => this.applyViewport());

    this.renderAcqStatus();
    this.renderRunStopButtons();
    this.renderLiveButtons();
    this.renderCursorReadout();
    this.renderMeasurements();
    this.renderSnapshotSection();
  }

  private applyViewport(): void {
    const t0 = Number(this.viewStartEl.value);
    const t1 = Number(this.viewEndEl.value);
    if (!Number.isFinite(t0) || !Number.isFinite(t1) || !this.renderer) return;
    this.renderer.setViewport(t0, t1);
    if (this.mode === "single") this.streamViewFollows = false;
    this.showViewRange(t0, t1);
    if (this.mode === "live" && this.liveViewId !== null) {
      this.setLiveViewState(pauseAtViewport(t0, t1));
      this.renderLiveStatus();
      this.flushViewUpdate();
      if (this.decodeActive) this.decodeDebouncer.call(undefined);
    }
  }
}

customElements.define(TAG, GraphModule);

registerModule({
  id: "graph",
  title: "Graph",
  factory: () => document.createElement(TAG) as GraphModule,
});
