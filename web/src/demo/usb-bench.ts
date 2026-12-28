import type { UsbDeviceDetails, UsbPort, UsbTreeNode } from "../proto/types";

/** The demo's USB topology: which device hangs on which port, and which ports can be switched. */

export const LOGIC_ID = "3-3.4.1";
export const SCOPE_ID = "3-3.4.2";
export const ESP_ID = "3-3.1";
export const UART_BRIDGE_ID = "3-3.2";

interface Leaf {
  readonly vid: number;
  readonly pid: number;
  readonly product: string;
  readonly instrument?: boolean;
  readonly speed?: string;
  readonly details: UsbDeviceDetails;
}

interface HubSpec {
  readonly bus: number;
  readonly path: readonly number[];
  readonly vid: number;
  readonly pid: number;
  readonly product: string;
  readonly switchable: boolean;
  readonly ports: Readonly<Record<number, Leaf | HubSpec>>;
  readonly portCount: number;
  readonly manufacturer: string;
}

const isHub = (spec: Leaf | HubSpec): spec is HubSpec => "ports" in spec;

const KEYBOARD: UsbDeviceDetails = {
  kind: "Keyboard",
  manufacturer: "Logitech",
  usb_version: "1.1",
  max_power_ma: 90,
  interfaces: [{ number: 0, class: 3, subclass: 1, protocol: 1, driver: "usbhid" }],
};
const ESP: UsbDeviceDetails = {
  kind: "Serial port",
  manufacturer: "Espressif",
  serial: "DE:MO:00:00:00:01",
  usb_version: "2.0",
  max_power_ma: 500,
  interfaces: [
    { number: 0, class: 2, subclass: 2, protocol: 1, driver: "cdc_acm" },
    { number: 1, class: 10, subclass: 2, protocol: 0, driver: "cdc_acm" },
    { number: 2, class: 255, subclass: 255, protocol: 1, name: "USB JTAG/serial debug unit" },
  ],
};
const UART: UsbDeviceDetails = {
  kind: "Serial port",
  manufacturer: "Silicon Labs",
  serial: "0001",
  usb_version: "1.1",
  max_power_ma: 100,
  interfaces: [{ number: 0, class: 255, subclass: 0, protocol: 0, driver: "cp210x" }],
};
const LOGIC: UsbDeviceDetails = {
  kind: "Logic analyzer",
  usb_version: "2.0",
  max_power_ma: 100,
  interfaces: [{ number: 0, class: 255, subclass: 255, protocol: 255, driver: "usbfs" }],
};
const SCOPE: UsbDeviceDetails = { ...LOGIC, kind: "Oscilloscope", manufacturer: "sigrok" };

const ROOTS: readonly HubSpec[] = [
  {
    bus: 1,
    path: [1],
    vid: 0x05e3,
    pid: 0x0608,
    product: "USB2.0 Hub",
    switchable: false,
    manufacturer: "Genesys Logic",
    portCount: 4,
    ports: { 2: { vid: 0x046d, pid: 0xc31c, product: "USB Keyboard", speed: "low", details: KEYBOARD } },
  },
  {
    bus: 3,
    path: [3],
    vid: 0x2109,
    pid: 0x2822,
    product: "USB2.0 Hub",
    manufacturer: "VIA Labs, Inc.",
    switchable: true,
    portCount: 4,
    ports: {
      1: { vid: 0x303a, pid: 0x1001, product: "ESP32-C6 dev board (USB JTAG/serial)", speed: "full", details: ESP },
      2: { vid: 0x10c4, pid: 0xea60, product: "CP2102 USB to UART bridge", speed: "full", details: UART },
      4: {
        bus: 3,
        path: [3, 4],
        vid: 0x0bda,
        pid: 0x5411,
        product: "USB2.1 Hub",
        manufacturer: "Generic",
        switchable: true,
        portCount: 4,
        ports: {
          1: { vid: 0x0925, pid: 0x3881, product: "fx2lafw logic analyzer", instrument: true, details: LOGIC },
          2: { vid: 0x1d50, pid: 0x608e, product: "FX2 oscilloscope", instrument: true, details: SCOPE },
        },
      },
    },
  },
];

export function busPath(bus: number, path: readonly number[]): string {
  return `${bus}-${path.join(".")}`;
}

export class UsbBench {
  /** Ports switched off, as `hub:port`. Everything else is on. */
  private readonly off = new Set<string>();
  /** Names and DUT marks given with `usb.label`, as `hub:port`. */
  private readonly labels = new Map<string, { label: string | null; dut: boolean }>();
  /** The user's lock (`true`) or unlock (`false`); absent means the automatic rule decides. */
  private readonly choices = new Map<string, boolean>();

  private findHub(hub: string, roots: readonly HubSpec[] = ROOTS): HubSpec | null {
    for (const root of roots) {
      if (busPath(root.bus, root.path) === hub) return root;
      const nested = Object.values(root.ports).filter(isHub);
      const found = this.findHub(hub, nested);
      if (found) return found;
    }
    return null;
  }

  /** The port as the wire shows it, or `null` for a hub or port that does not exist. */
  port(hubId: string, number: number): UsbPort | null {
    const hub = this.findHub(hubId);
    if (!hub || number < 1 || number > hub.portCount) return null;
    return this.buildPort(hub, number);
  }

  /** Device id on this port, even while it is off. */
  deviceIdAt(hubId: string, number: number): string | null {
    const hub = this.findHub(hubId);
    if (!hub?.ports[number]) return null;
    return busPath(hub.bus, [...hub.path, number]);
  }

  isOn(deviceId: string): boolean {
    const [bus, rest] = deviceId.split("-");
    const parts = (rest ?? "").split(".").map(Number);
    for (let i = 1; i < parts.length; i++) {
      const hub = `${bus}-${parts.slice(0, i).join(".")}`;
      if (this.off.has(`${hub}:${parts[i]}`)) return false;
    }
    return true;
  }

  setPower(hub: string, number: number, on: boolean): void {
    if (on) this.off.delete(`${hub}:${number}`);
    else this.off.add(`${hub}:${number}`);
  }

  setChoice(hub: string, number: number, choice: boolean | null): void {
    if (choice === null) this.choices.delete(`${hub}:${number}`);
    else this.choices.set(`${hub}:${number}`, choice);
  }

  /** As the server: an empty name clears it, and leaving `dut` out keeps the mark. */
  setLabel(hub: string, number: number, label: string | null, dut?: boolean | null): { label: string | null; dut: boolean } {
    const key = `${hub}:${number}`;
    const entry = { label: label?.trim() || null, dut: dut ?? this.labels.get(key)?.dut ?? false };
    this.labels.set(key, entry);
    return entry;
  }

  tree(): UsbTreeNode[] {
    return ROOTS.map((root) => this.buildHub(root));
  }

  private buildHub(hub: HubSpec): UsbTreeNode {
    const ports: UsbPort[] = [];
    for (let n = 1; n <= hub.portCount; n++) ports.push(this.buildPort(hub, n));
    return {
      bus: hub.bus,
      port_path: [...hub.path],
      vid: hub.vid,
      pid: hub.pid,
      product: hub.product,
      speed: "high",
      is_hub: true,
      ppps: hub.switchable,
      is_instrument: false,
      ports,
      details: { kind: "Hub", manufacturer: hub.manufacturer, usb_version: "2.1", interfaces: [] },
    };
  }

  private buildPort(hub: HubSpec, number: number): UsbPort {
    const hubId = busPath(hub.bus, hub.path);
    const key = `${hubId}:${number}`;
    const attached = hub.ports[number];
    const on = !this.off.has(key);
    const derived = attached && isHub(attached)
      ? `feeds hub ${busPath(attached.bus, attached.path)}: switching it cuts every device behind it`
      : null;
    const choice = this.choices.get(key) ?? null;
    const isProtected = choice ?? derived !== null;
    const protection = isProtected ? (derived && choice !== true ? derived : "locked by you") : null;
    const switchable = hub.switchable && !isProtected;
    let device: UsbTreeNode | null = null;
    if (attached && on) {
      device = isHub(attached)
        ? this.buildHub(attached)
        : {
            bus: hub.bus,
            port_path: [...hub.path, number],
            vid: attached.vid,
            pid: attached.pid,
            product: attached.product,
            speed: attached.speed ?? "high",
            is_hub: false,
            ppps: null,
            is_instrument: attached.instrument ?? false,
            ports: [],
            details: attached.details,
          };
    }
    return {
      number,
      power: hub.switchable ? on : null,
      power_switchable: hub.switchable,
      protected: isProtected,
      protection,
      derived_protection: derived,
      user_choice: choice,
      label: this.labels.get(key)?.label ?? null,
      dut: this.labels.get(key)?.dut ?? false,
      switchable,
      non_switchable_reason: switchable ? null : hub.switchable ? protection : "the hub this port is on cannot switch single ports",
      device,
      last_device: attached && !on ? attached.product : null,
    };
  }
}
