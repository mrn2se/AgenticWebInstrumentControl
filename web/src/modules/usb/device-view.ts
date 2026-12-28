import type { UsbCycleResult, UsbInterface } from "../../proto/types";
import { collisionNote, type PortRow } from "./tree-model";

/**
 * The words on a row of the USB tree: what a device is, and the facts about
 * it. Pure, like the other view models here; `index.ts` only places them.
 */

export function formatVidPid(vid: number, pid: number): string {
  return `${hex(vid, 4)}:${hex(pid, 4)}`;
}

function hex(value: number, digits: number): string {
  return value.toString(16).padStart(digits, "0");
}

/** Speeds arrive as `nusb` names them, or as sysfs numbers from the simulated bus. */
const SPEEDS: Readonly<Record<string, string>> = {
  low: "1.5 Mbit/s",
  full: "12 Mbit/s",
  high: "480 Mbit/s",
  super: "5 Gbit/s",
  superplus: "10 Gbit/s",
};

export function formatSpeed(speed: string | null): string | null {
  if (!speed) return null;
  const known = SPEEDS[speed.toLowerCase()];
  if (known) return known;
  return /^[\d.]+$/.test(speed) ? `${speed} Mbit/s` : speed;
}

/** The device's own name, or what a port without a device is. */
export function deviceName(row: PortRow): string {
  if (!row.empty) return row.product ?? row.kind ?? "Unknown device";
  if (row.power !== false) return "Empty";
  return row.lastDevice ? `Off, last seen: ${row.lastDevice}` : "Off";
}

/** The facts under the name, most useful first. */
export function deviceFacts(row: PortRow): string[] {
  if (row.empty) return [];
  const facts: (string | null)[] = [];
  if (row.isHub) {
    if (row.portCount !== null) facts.push(`${row.portCount} ${row.portCount === 1 ? "port" : "ports"}`);
    if (row.ppps !== null) facts.push(row.ppps ? "can switch each port" : "cannot switch single ports");
  }
  facts.push(row.details?.manufacturer ?? null);
  if (row.vid !== null && row.pid !== null) facts.push(formatVidPid(row.vid, row.pid));
  facts.push(formatSpeed(row.speed));
  const mA = row.details?.max_power_ma;
  if (mA) facts.push(`up to ${mA} mA`);
  facts.push(collisionNote(row.vid, row.pid));
  return facts.filter((f): f is string => f !== null);
}

/** Name/value pairs for the opened row. */
export function detailRows(row: PortRow): [string, string][] {
  const d = row.details;
  const rows: [string, string | null | undefined][] = [
    ["Bus path", row.key],
    ["Serial number", d?.serial],
    ["USB version", d?.usb_version],
  ];
  return rows.filter((r): r is [string, string] => !!r[1]);
}

const CLASS_NAMES: Readonly<Record<number, string>> = {
  0x01: "Audio",
  0x02: "Communications (CDC)",
  0x03: "HID",
  0x06: "Imaging",
  0x07: "Printer",
  0x08: "Mass storage",
  0x09: "Hub",
  0x0a: "CDC data",
  0x0b: "Smart card",
  0x0e: "Video",
  0xe0: "Wireless",
  0xef: "Miscellaneous",
  0xfe: "Application specific",
  0xff: "Vendor specific",
};

export function describeInterface(i: UsbInterface): string {
  const codes = [i.class, i.subclass, i.protocol].map((c) => hex(c, 2)).join("/");
  const name = i.name ? ` "${i.name}"` : "";
  const driver = i.driver ? `driver ${i.driver}` : "no driver";
  return `${i.number}: ${CLASS_NAMES[i.class] ?? "Class"} (${codes})${name}, ${driver}`;
}

/** What a finished power cycle did, for the row it happened on. */
export function describeCycle(result: UsbCycleResult): string {
  if (!result.device) return "Power-cycled. Nothing has come back on this port yet.";
  const after = result.enumerated_after_s;
  return typeof after === "number" ? `Power-cycled, back after ${after.toFixed(1)} s.` : "Power-cycled, and back.";
}
