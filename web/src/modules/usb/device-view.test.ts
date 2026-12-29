import { describe, expect, it } from "vitest";
import type { UsbTreeResult } from "../../proto/types";
import { describeCycle, describeInterface, detailRows, deviceFacts, deviceName, formatSpeed } from "./device-view";
import { benchTree } from "./fixtures";
import { flattenTree, type PortRow } from "./tree-model";

function row(key: string, change: (tree: UsbTreeResult) => void = () => {}): PortRow {
  const tree = benchTree();
  change(tree);
  return flattenTree(tree).find((r) => r.key === key)!;
}

describe("device names", () => {
  it("falls back from the product to the type", () => {
    expect(deviceName(row("3-3.4.2"))).toBe("FX2 oscilloscope (unprogrammed)");
    expect(deviceName(row("3-3.3"))).toBe("Unknown device");
    const typed = row("3-3.3", (t) => { t.roots[0]!.ports[2]!.device!.details = { kind: "Logic analyzer", interfaces: [] }; });
    expect(deviceName(typed)).toBe("Logic analyzer");
  });

  it("tells an empty port from one that is switched off, and says what was on it", () => {
    expect(deviceName(row("3-3.1", (t) => { t.roots[0]!.ports[0]!.power = true; }))).toBe("Empty");
    expect(deviceName(row("3-3.1", (t) => { t.roots[0]!.ports[0]!.power = null; }))).toBe("Empty");
    expect(deviceName(row("3-3.1"))).toBe("Off");
    expect(deviceName(row("3-3.1", (t) => { t.roots[0]!.ports[0]!.last_device = "CP2102"; }))).toBe("Off, last seen: CP2102");
  });
});

describe("device facts", () => {
  it("lists what is known and leaves out what is not", () => {
    const uart = row("3-3.4.2", (t) => {
      const d = t.roots[0]!.ports[3]!.device!.ports[1]!.device!;
      d.details = { manufacturer: "Acme", serial: "A1", max_power_ma: 100, usb_version: "2.0", interfaces: [] };
    });
    expect(deviceFacts(uart)).toEqual(["Acme", "04b4:602a", "480 Mbit/s", "up to 100 mA"]);
    expect(detailRows(uart)).toEqual([["Bus path", "3-3.4.2"], ["Serial number", "A1"], ["USB version", "2.0"]]);
    expect(deviceFacts(row("3-3.4.2"))).toEqual(["04b4:602a", "480 Mbit/s"]);
    expect(deviceFacts(row("3-3.1"))).toEqual([]);
  });

  it("says whether a hub can switch its ports, but not when that is unknown", () => {
    expect(deviceFacts(row("3-3")).slice(0, 2)).toEqual(["4 ports", "can switch each port"]);
    expect(deviceFacts(row("3-3", (t) => { t.roots[0]!.ppps = null; }))).toEqual(["4 ports", "2109:2822", "480 Mbit/s"]);
  });

  it("keeps the warning about the ambiguous analyzer ID", () => {
    expect(deviceFacts(row("3-3.3")).at(-1)).toMatch(/switch in logic position/);
  });

  it("reads speeds by name and by number", () => {
    expect(formatSpeed("Super")).toBe("5 Gbit/s");
    expect(formatSpeed("480")).toBe("480 Mbit/s");
    expect(formatSpeed("Warp")).toBe("Warp");
    expect(formatSpeed(null)).toBeNull();
  });
});

describe("interfaces and power cycles", () => {
  it("names the class, the codes and the driver", () => {
    expect(describeInterface({ number: 0, class: 2, subclass: 2, protocol: 1, driver: "cdc_acm" }))
      .toBe("0: Communications (CDC) (02/02/01), driver cdc_acm");
    expect(describeInterface({ number: 1, class: 0xff, subclass: 0, protocol: 0, name: "CMSIS-DAP v2" }))
      .toBe('1: Vendor specific (ff/00/00) "CMSIS-DAP v2", no driver');
  });

  it("does not claim a device is back when none was seen", () => {
    const base = { hub: "3-3", port: 3, off_ms: 1000 };
    expect(describeCycle({ ...base, device: benchTree().roots[0]!, enumerated_after_s: 0.64 })).toBe("Power-cycled, back after 0.6 s.");
    expect(describeCycle(base)).toMatch(/Nothing has come back/);
  });
});
