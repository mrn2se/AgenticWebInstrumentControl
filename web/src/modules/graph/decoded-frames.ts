import type { AnnotationLane, AnnotationBox } from "../../render/types";
import type { DecodedAnnotation } from "../../proto/types";
import { formatSiDuration } from "../../format";

/**
 * Turns a decode result into what the side panel renders (SPECIFICATION.md
 * T21: "a list of decoded frames in the side panel. Clicking one centers the
 * view on it") and into the renderer's annotation-lane shape — the same
 * split `search-ui.ts` makes between "what the server said" and "what the
 * panel shows for it".
 *
 * `originSeconds` is where the decoded span starts on the plot's own axis, and
 * every time here is on that axis. A decoder counts samples from the start of
 * what it was given, while the plot places a capture at the stream time its
 * frames carry (`t0Ns`): the frame list read `256.000 µs` for a frame the plot
 * drew at 6.6 ms, so a row could not be found in the picture (B-71).
 */

export interface DecodedFrameRow {
  readonly index: number;
  readonly tSeconds: number;
  readonly durationSeconds: number;
  readonly label: string;
  readonly startSample: number;
  readonly endSample: number;
}

/**
 * One row per protocol unit, with what it carried. For UART and CAN that is
 * a frame-level annotation, whose text already says it. An I²C, SPI or 1-Wire
 * unit is spread over several annotations: its frame level holds only the
 * START, the STOP or the chip select, and the address and bytes are fields
 * one level down. Listing the frame level alone read "S, P, S, P" with no
 * byte anywhere, so those are folded here into the transaction they belong to:
 * `0x3C W: 00 A5` from START to STOP, `MOSI 9F 01` while CS is asserted.
 */
export function decodedFrameRows(
  annotations: readonly DecodedAnnotation[],
  rateHz: number,
  originSeconds = 0,
): DecodedFrameRow[] {
  const rate = rateHz > 0 ? rateHz : 1;
  return groupAnnotations(annotations).map((unit, index) => ({
    index,
    tSeconds: originSeconds + unit.start / rate,
    durationSeconds: (unit.end - unit.start) / rate,
    label: unit.label,
    startSample: unit.start,
    endSample: unit.end,
  }));
}

/** Values listed in one row before the rest is only counted. */
const MAX_LISTED_VALUES = 32;
/** Without a chip select, a pause of more than this many words ends an SPI burst (the server's transactions do the same). */
const SPI_GAP_WORDS = 2;

interface Unit {
  readonly start: number;
  readonly end: number;
  readonly label: string;
}

/** A transaction being collected. */
interface Open {
  readonly kind: "i2c" | "spi-cs" | "spi-burst" | "one-wire";
  readonly start: number;
  end: number;
  /** What the unit begins with: the address, the ROM command. */
  readonly head: string[];
  readonly data: number[];
  readonly mosi: (number | null)[];
  readonly miso: (number | null)[];
  /** What went wrong. */
  readonly notes: string[];
  /** Length of the last SPI word, the unit of the gap between bursts. */
  wordLength: number;
  read: boolean;
  nacked: boolean;
}

function hexValues(values: readonly (number | null)[]): string {
  const widest = Math.max(0, ...values.map((v) => (v ?? 0).toString(16).length));
  const digits = Math.max(2, widest + (widest % 2));
  const listed = values
    .slice(0, MAX_LISTED_VALUES)
    .map((v) => (v === null ? "-".repeat(digits) : v.toString(16).toUpperCase().padStart(digits, "0")))
    .join(" ");
  return values.length > MAX_LISTED_VALUES ? `${listed} … (${values.length} in all)` : listed;
}

function unitLabel(open: Open): string {
  const parts: string[] = [];
  const head = open.head.join(" ");
  const data = open.data.length > 0 ? hexValues(open.data) : "";
  if (head && data) parts.push(`${head}: ${data}`);
  else if (head || data) parts.push(head || data);
  if (open.mosi.some((v) => v !== null)) parts.push(`MOSI ${hexValues(open.mosi)}`);
  if (open.miso.some((v) => v !== null)) parts.push(`MISO ${hexValues(open.miso)}`);
  parts.push(...open.notes);
  if (parts.length > 0) return parts.join(" · ");
  return open.kind === "i2c" ? "START without an address" : "CS active, no words";
}

function groupAnnotations(annotations: readonly DecodedAnnotation[]): Unit[] {
  const units: Unit[] = [];
  let open: Open | null = null;

  const close = (): void => {
    if (open) units.push({ start: open.start, end: open.end, label: unitLabel(open) });
    open = null;
  };
  const begin = (kind: Open["kind"], a: DecodedAnnotation): Open => {
    close();
    const next: Open = {
      kind,
      start: a.start_sample,
      end: a.end_sample,
      head: [],
      data: [],
      mosi: [],
      miso: [],
      notes: [],
      wordLength: 0,
      read: false,
      nacked: false,
    };
    open = next;
    return next;
  };
  const alone = (a: DecodedAnnotation): void => {
    close();
    units.push({ start: a.start_sample, end: a.end_sample, label: a.text });
  };

  for (const a of annotations) {
    const kind = a.kind;
    // Read through a call: assignments inside the closures above are not
    // seen by the compiler's narrowing.
    const current = ((): Open | null => open)();
    switch (kind.kind) {
      case "start":
        begin("i2c", a);
        break;
      case "repeated_start":
        begin("i2c", a).head.push("Sr");
        break;
      case "stop":
        if (current?.kind === "i2c") {
          current.end = a.end_sample;
          close();
        }
        break;
      case "address":
        if (current?.kind === "i2c") {
          current.head.push(a.text);
          current.read = kind.read;
          current.end = a.end_sample;
        }
        break;
      case "ack":
      case "nack":
        if (current?.kind === "i2c") {
          current.end = a.end_sample;
          // The master ends a read by not acknowledging its last byte: normal.
          const endOfRead = current.read && current.data.length > 0;
          if (kind.kind === "nack" && !endOfRead && !current.nacked) {
            current.nacked = true;
            current.notes.push(current.data.length > 0 ? `NACK at byte ${current.data.length}` : "NACK");
          }
        }
        break;
      case "chip_select":
        if (kind.active) {
          begin("spi-cs", a);
        } else if (current?.kind === "spi-cs") {
          current.end = a.end_sample;
          close();
        }
        break;
      case "word": {
        let into: Open | null = current;
        if (into?.kind === "spi-burst" && a.start_sample - into.end > SPI_GAP_WORDS * into.wordLength) into = null;
        if (into?.kind !== "spi-cs" && into?.kind !== "spi-burst") into = begin("spi-burst", a);
        into.mosi.push(kind.mosi);
        into.miso.push(kind.miso);
        into.wordLength = Math.max(1, a.end_sample - a.start_sample);
        into.end = a.end_sample;
        break;
      }
      case "one_wire_reset":
        begin("one-wire", a).head.push(a.text);
        break;
      case "one_wire_rom_command":
      case "one_wire_rom":
        if (current?.kind === "one-wire") {
          current.head.push(a.text);
          current.end = a.end_sample;
        }
        break;
      default:
        if (current && a.level > 0) {
          if (kind.kind === "data") current.data.push(kind.value);
          else if (kind.kind === "incomplete" || kind.kind === "error") current.notes.push(a.text);
          else break; // a single bit
          current.end = Math.max(current.end, a.end_sample);
        } else if (current && kind.kind === "incomplete") {
          // The decoded range ended inside the transaction.
          current.notes.push(a.text);
          current.end = Math.max(current.end, a.end_sample);
        } else if (a.level === 0) {
          alone(a);
        }
    }
  }
  close();
  return units;
}

export function formatDecodedFrameTimestamp(row: DecodedFrameRow): string {
  return formatSiDuration(row.tSeconds);
}

/**
 * Turns a flat decode result into the single-channel `AnnotationLane` the
 * `WaveformRenderer` interface takes (SPEC §6, T21) — every annotation came
 * from decoding one role bound to one hardware channel, so they all sit
 * under that one channel's lane; a caller with several simultaneously
 * decoded channels calls this once per channel and concatenates the lanes.
 */
export function annotationLaneFor(
  channel: number,
  annotations: readonly DecodedAnnotation[],
  rateHz: number,
  originSeconds = 0,
): AnnotationLane {
  const rate = rateHz > 0 ? rateHz : 1;
  const boxes: AnnotationBox[] = annotations.map((a) => ({
    t0: originSeconds + a.start_sample / rate,
    t1: originSeconds + a.end_sample / rate,
    level: a.level,
    label: boxLabel(a),
  }));
  return { channel, boxes };
}

/**
 * The text in an annotation's box on the plot. An SPI word is spelled out for
 * the list and for agents (`MOSI=0x9F MISO=--`), far too long for the width of
 * eight clocks, so its box stayed empty: here just the values, `9F` or, with
 * both lines decoded, `9F/00`.
 */
function boxLabel(a: DecodedAnnotation): string {
  if (a.kind.kind !== "word") return a.text;
  const values = [a.kind.mosi, a.kind.miso].filter((v) => v !== null);
  return values.length > 0 ? values.map((v) => hexValues([v])).join("/") : a.text;
}
