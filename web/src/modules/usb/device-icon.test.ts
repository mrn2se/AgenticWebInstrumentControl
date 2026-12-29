import { describe, expect, it } from "vitest";
import { iconKind } from "./device-icon";

describe("iconKind", () => {
  const row = { isHub: false, isInstrument: false, kind: null, empty: false };
  it("tells hubs, instruments, serial ports, empty ports and the rest apart", () => {
    expect(iconKind({ ...row, isHub: true, kind: "Hub" })).toBe("hub");
    expect(iconKind({ ...row, isInstrument: true, kind: "Logic analyzer" })).toBe("instrument");
    expect(iconKind({ ...row, kind: "Serial port" })).toBe("serial");
    expect(iconKind({ ...row, empty: true })).toBe("empty");
    expect(iconKind(row)).toBe("device");
  });
});
