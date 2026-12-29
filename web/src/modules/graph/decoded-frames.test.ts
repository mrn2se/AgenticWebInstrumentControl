import { describe, expect, it } from "vitest";
import { annotationLaneFor, decodedFrameRows, formatDecodedFrameTimestamp } from "./decoded-frames";
import type { DecodedAnnotation } from "../../proto/types";

function ann(over: Partial<DecodedAnnotation>): DecodedAnnotation {
  return {
    start_sample: 0,
    end_sample: 10,
    level: 0,
    kind: { kind: "data", value: 0x41 },
    text: "0x41",
    ...over,
  };
}

describe("decodedFrameRows", () => {
  type Kind = DecodedAnnotation["kind"];
  /** Annotations 10 samples long, one every 20 samples, unless placed. */
  const seq = (...items: [number, Kind, string, number?][]): DecodedAnnotation[] =>
    items.map(([level, kind, text, at], i) => ({
      level,
      kind,
      text,
      start_sample: at ?? i * 20,
      end_sample: (at ?? i * 20) + 10,
    }));
  const labels = (anns: readonly DecodedAnnotation[]) => decodedFrameRows(anns, 1_000_000).map((r) => r.label);
  const start: [number, Kind, string] = [0, { kind: "start" }, "S"];
  const stop: [number, Kind, string] = [0, { kind: "stop" }, "P"];
  const ack: [number, Kind, string] = [2, { kind: "ack" }, "A"];
  const nack: [number, Kind, string] = [2, { kind: "nack" }, "N"];
  const address = (read: boolean): [number, Kind, string] => [
    1,
    { kind: "address", address: 0x50, read },
    read ? "0x50 R" : "0x50 W",
  ];
  const data = (value: number): [number, Kind, string] => [1, { kind: "data", value }, `0x${value.toString(16)}`];
  const word = (mosi: number | null, miso: number | null, at?: number): [number, Kind, string, number?] => [
    1,
    { kind: "word", mosi, miso },
    "word",
    at,
  ];

  it("lists an I2C transaction with its address and bytes, not S and P", () => {
    const anns = seq(start, address(false), ack, data(0), ack, data(0xa5), ack, stop);
    const rows = decodedFrameRows(anns, 1_000_000);
    expect(rows.map((r) => r.label)).toEqual(["0x50 W: 00 A5"]);
    expect(rows[0]!.durationSeconds).toBeCloseTo(150e-6);
    expect([rows[0]!.startSample, rows[0]!.endSample]).toEqual([0, 150]);
  });

  it("splits at a repeated START and takes the NACK that ends a read as normal", () => {
    const sr: [number, Kind, string] = [0, { kind: "repeated_start" }, "Sr"];
    expect(labels(seq(start, address(false), ack, data(0x10), ack, sr, address(true), ack, data(0x7f), nack, stop))).toEqual(
      ["0x50 W: 10", "Sr 0x50 R: 7F"],
    );
  });

  it("names a NACK by what was not acknowledged", () => {
    expect(labels(seq(start, address(false), nack, stop))).toEqual(["0x50 W · NACK"]);
    expect(labels(seq(start, address(false), ack, data(1), nack, data(2), nack, stop))).toEqual([
      "0x50 W: 01 02 · NACK at byte 1",
    ]);
  });

  it("lists an SPI transfer per chip select with both data lines", () => {
    const cs = (active: boolean): [number, Kind, string] => [0, { kind: "chip_select", active }, "CS"];
    expect(labels(seq(cs(true), word(0x9f, null), word(1, null), cs(false)))).toEqual(["MOSI 9F 01"]);
    expect(labels(seq(cs(true), word(0x9f, 0), word(0, 0xef), cs(false)))).toEqual(["MOSI 9F 00 · MISO 00 EF"]);
    expect(labels(seq(cs(true), word(0xabc, null), word(1, null), cs(false)))).toEqual(["MOSI 0ABC 0001"]);
  });

  it("splits SPI words without a chip select at a pause", () => {
    expect(labels(seq(word(1, null, 0), word(2, null, 12), word(3, null, 500)))).toEqual(["MOSI 01 02", "MOSI 03"]);
  });

  it("cuts a long transaction and says how long it was", () => {
    const many = Array.from({ length: 100 }, () => data(0xff));
    const [label] = labels(seq(start, address(false), ...many, stop));
    expect(label).toMatch(/FF … \(100 in all\)$/);
  });

  it("keeps a frame whose fields and bits follow it as one row", () => {
    expect(labels(seq([0, { kind: "data", value: 0x41 }, "0x41"], [2, { kind: "start" }, "bit"]))[0]).toBe("0x41");
  });

  it("converts sample indices to seconds using the given rate", () => {
    const anns = [ann({ start_sample: 500_000, end_sample: 600_000 })];
    const rows = decodedFrameRows(anns, 1_000_000);
    expect(rows[0]!.tSeconds).toBeCloseTo(0.5, 9);
  });

  it("indexes rows in order, starting at 0", () => {
    const anns = [ann({}), ann({})];
    const rows = decodedFrameRows(anns, 1_000_000);
    expect(rows.map((r) => r.index)).toEqual([0, 1]);
  });

  it("never divides by zero for a degenerate rate", () => {
    const anns = [ann({ start_sample: 42 })];
    expect(() => decodedFrameRows(anns, 0)).not.toThrow();
  });
});

describe("formatDecodedFrameTimestamp", () => {
  it("formats using the shared SI-duration formatter", () => {
    const row = { index: 0, tSeconds: 0.5, durationSeconds: 0, label: "x", startSample: 0, endSample: 1 };
    expect(formatDecodedFrameTimestamp(row)).toMatch(/500\.000 ms|0\.500 s/);
  });
});

describe("annotationLaneFor", () => {
  it("carries the given channel and converts every annotation to a time-domain box", () => {
    const anns = [ann({ start_sample: 100, end_sample: 200, level: 1, text: "0x41" })];
    const lane = annotationLaneFor(5, anns, 1_000_000);
    expect(lane.channel).toBe(5);
    expect(lane.boxes).toEqual([{ t0: 0.0001, t1: 0.0002, level: 1, label: "0x41" }]);
  });

  it("labels an SPI word with its values alone", () => {
    const label = (mosi: number | null, miso: number | null) =>
      annotationLaneFor(0, [ann({ level: 1, kind: { kind: "word", mosi, miso }, text: "MOSI=0x9F MISO=--" })], 1).boxes[0]!.label;
    expect(label(0x9f, null)).toBe("9F");
    expect(label(1, 0xef)).toBe("01/EF");
  });

  it("produces an empty lane for no annotations", () => {
    expect(annotationLaneFor(3, [], 1_000_000).boxes).toEqual([]);
  });
});

// B-71: a triggered scope capture showed `256.000 µs — 0x100 [8] …` in the
// frame list while the plot drew that frame at ~6.6 ms, because a decoder
// counts samples from the start of what it was given and the plot places the
// capture at the stream time its frames carry. One axis now.
describe("the decoded span's origin on the plot's axis", () => {
  const annotations: DecodedAnnotation[] = [
    ann({ start_sample: 2048, end_sample: 4096, level: 0, text: "0x100 [8]" }),
    ann({ start_sample: 2048, end_sample: 2100, level: 1, text: "id" }),
  ];

  it("places frame rows where the plot draws them", () => {
    const captureStartsAt = 6.6e-3; // the capture's own t0 within the stream
    const [row] = decodedFrameRows(annotations, 8_000_000, captureStartsAt);
    expect(row).toBeDefined();
    // 2048 samples at 8 MS/s is 256 µs *into the capture*, and the capture
    // starts 6.6 ms into the stream.
    expect(row!.tSeconds).toBeCloseTo(6.6e-3 + 256e-6, 12);
    expect(formatDecodedFrameTimestamp(row!)).not.toBe("256.000 µs");
  });

  it("shifts the annotation boxes by the same origin", () => {
    const lane = annotationLaneFor(4, annotations, 8_000_000, 6.6e-3);
    expect(lane.boxes[0]!.t0).toBeCloseTo(6.6e-3 + 256e-6, 12);
    expect(lane.boxes[0]!.t1).toBeCloseTo(6.6e-3 + 512e-6, 12);
    // Rows and boxes have to agree, or clicking a row would centre the plot
    // somewhere the frame is not.
    const [row] = decodedFrameRows(annotations, 8_000_000, 6.6e-3);
    expect(lane.boxes[0]!.t0).toBeCloseTo(row!.tSeconds, 12);
  });

  it("defaults to no shift, which is what a recording's own timeline needs", () => {
    const [row] = decodedFrameRows(annotations, 8_000_000);
    expect(row!.tSeconds).toBeCloseTo(256e-6, 12);
    expect(annotationLaneFor(4, annotations, 8_000_000).boxes[0]!.t0).toBeCloseTo(256e-6, 12);
  });
});
