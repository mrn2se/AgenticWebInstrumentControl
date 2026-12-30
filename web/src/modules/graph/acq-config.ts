import type { AcqConfig, Slope, Trigger } from "../../proto/types";

/**
 * Builds an `acq.configure` request body (SPEC §3.1) from the control
 * panel's form state — sample rate, sample count, enabled channels, and the
 * edge trigger (channel/slope/level). Kept separate from `index.ts`'s DOM
 * wiring so the mapping from "what the user picked" to "what goes on the
 * wire" is testable without a `document`.
 */
export interface TriggerFormState {
  readonly enabled: boolean;
  readonly channel: number;
  readonly slope: Slope;
  readonly level: number;
}

export interface AcqFormState {
  readonly rateHz: number;
  readonly samples: number;
  readonly enabledChannels: readonly number[];
  readonly trigger: TriggerFormState;
  /**
   * Analog only: the selected ± full-scale range for each enabled channel,
   * in `enabledChannels` order. Omitted for digital devices.
   */
  readonly rangesV?: readonly number[];
}

export function buildAcqConfig(form: AcqFormState): AcqConfig {
  const trigger: Trigger | null = form.trigger.enabled
    ? { kind: "edge", channel: form.trigger.channel, slope: form.trigger.slope, level: form.trigger.level }
    : null;
  const cfg: AcqConfig = {
    rate_hz: form.rateHz,
    channels: [...form.enabledChannels],
    samples: form.samples,
    trigger,
  };
  if (form.rangesV && form.rangesV.length > 0) cfg.ranges_v = [...form.rangesV];
  return cfg;
}

/**
 * How long a Single capture lasts unless the user says otherwise, ms. It used
 * to be 1024 samples - 64 µs at an analyzer's top rate, flat lines on nearly
 * every bus. A scope's is shorter, since its samples are drawn one by one, but
 * long enough to meet a sensor that is read every 10 ms: at 2 ms, 2 of 8
 * captures of such a bus had anything on it.
 */
export function defaultCaptureMs(analog: boolean): number {
  return analog ? 20 : 200;
}

/** The samples a capture of `ms` milliseconds takes; `fallbackMs` stands in for an empty or impossible entry. */
export function samplesForCapture(ms: number, rateHz: number, fallbackMs: number): number {
  const span = Number.isFinite(ms) && ms > 0 ? ms : fallbackMs;
  return Math.max(1, Math.round((span / 1000) * rateHz));
}

/**
 * The project convention (SPEC §5): the trigger event
 * lands at the capture's midpoint, giving equal pre- and post-trigger
 * history. Returns the sample index (0-based) that a trigger marker should
 * be drawn at for a capture of `samples` total.
 */
export function triggerSampleIndex(samples: number): number {
  return Math.floor(samples / 2);
}

/** A level most logic crosses, 1.8 V to 5 V, V. */
const LOGIC_LEVEL_V = 1.5;
/** A smaller swing than this share of the range is noise or a flat line, not a signal to put a level through. */
const MIN_SWING_OF_RANGE = 0.05;

/**
 * The trigger level until the user sets one, V: halfway between the lowest and
 * highest voltage the channel has shown (`seen`), else a usual logic level, or
 * half the range on one too small for that. It used to be 0 V, which a 0-3.3 V
 * line never crosses, so the trigger never fired.
 */
export function defaultTriggerLevel(rangeV: number, seen: { readonly min: number; readonly max: number } | null): number {
  if (seen) {
    // Only the part the range can read: a level beyond it is never crossed.
    const min = Math.max(seen.min, -rangeV);
    const max = Math.min(seen.max, rangeV);
    if (max - min >= MIN_SWING_OF_RANGE * rangeV) return Number(((min + max) / 2).toFixed(max - min >= 1 ? 1 : 2));
  }
  return rangeV > LOGIC_LEVEL_V ? LOGIC_LEVEL_V : Number((rangeV / 2).toFixed(2));
}
