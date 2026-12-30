import { describe, expect, it } from "vitest";
import type { DeviceInfo, RecordingSummary } from "../../proto/types";
import { decodeChannels, decodeDevices } from "./decode-devices";

const analyzer = {
  id: "3-4.3",
  label: "Analyzer",
  capabilities: [{ kind: "digital", channels: 2, max_rate_hz: 1, rates_hz: [1] }],
} as unknown as DeviceInfo;
const supply = { id: "3-1", label: "PSU", capabilities: [] } as unknown as DeviceInfo;
const recording = (over: object): RecordingSummary =>
  ({ rec: 1, device: "3-4.3", kind: "digital", state: "recording", channels: [{ channel: 1, name: "D1" }], ...over }) as unknown as RecordingSummary;

describe("decode devices", () => {
  it("offers devices with digital lines, and says which are being recorded", () => {
    expect(decodeDevices([analyzer, supply], [])).toEqual([{ id: "3-4.3", label: "Analyzer", live: false }]);
    expect(decodeDevices([analyzer], [recording({})])[0]?.live).toBe(true);
    expect(decodeDevices([analyzer], [recording({ state: "stopped" })])[0]?.live).toBe(false);
  });

  it("offers the recorded lines while recording, else all of them", () => {
    expect(decodeChannels([analyzer], [recording({})], "3-4.3")).toEqual([{ channel: 1, label: "D1" }]);
    expect(decodeChannels([analyzer], [], "3-4.3").map((c) => c.label)).toEqual(["D0", "D1"]);
    expect(decodeChannels([analyzer], [], "gone")).toEqual([]);
  });
});
