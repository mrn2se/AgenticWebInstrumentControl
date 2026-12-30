import type { DeviceInfo, RecordingSummary } from "../../proto/types";
import { buildControlSchema, isDigitalControl } from "../graph/capabilities";

/** A device whose lines the terminal can decode live. */
export interface DecodeDevice {
  readonly id: string;
  readonly label: string;
  /** It is being recorded right now, so a decode starts at once. */
  readonly live: boolean;
}

function liveRecording(recordings: readonly RecordingSummary[], device: string): RecordingSummary | undefined {
  return recordings.find((r) => r.device === device && r.state === "recording" && r.kind === "digital");
}

function digitalLines(device: DeviceInfo): { channel: number; label: string }[] {
  return buildControlSchema(device.capabilities)
    .channels.filter(isDigitalControl)
    .map(({ channel, label }) => ({ channel, label }));
}

export function decodeDevices(devices: readonly DeviceInfo[], recordings: readonly RecordingSummary[]): DecodeDevice[] {
  return devices
    .filter((d) => digitalLines(d).length > 0)
    .map((d) => ({ id: d.id, label: d.label ?? d.id, live: liveRecording(recordings, d.id) !== undefined }));
}

/** The lines to offer: those being recorded, else all the device has. */
export function decodeChannels(
  devices: readonly DeviceInfo[],
  recordings: readonly RecordingSummary[],
  device: string,
): { channel: number; label: string }[] {
  const live = liveRecording(recordings, device);
  if (live) return live.channels.map((c) => ({ channel: c.channel, label: c.name }));
  const info = devices.find((d) => d.id === device);
  return info ? digitalLines(info) : [];
}
