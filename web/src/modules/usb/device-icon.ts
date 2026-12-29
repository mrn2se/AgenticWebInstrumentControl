import type { PortRow } from "./tree-model";

/** What a row's icon shows. */
export type IconKind = "hub" | "instrument" | "serial" | "empty" | "device";

/** The icon for a row: what is plugged in, or was before the port was switched off. */
export function iconKind(row: Pick<PortRow, "isHub" | "isInstrument" | "kind" | "empty">): IconKind {
  if (row.empty) return "empty";
  if (row.isHub) return "hub";
  if (row.isInstrument) return "instrument";
  if (row.kind === "Serial port") return "serial";
  return "device";
}

/** Drawn on a 16 x 16 grid with the text color, so they follow the theme. */
const PATHS: Record<IconKind, string> = {
  // One line in, three out.
  hub: '<path d="M8 2v4M8 6 3.5 10.5M8 6v4.5M8 6l4.5 4.5"/><circle cx="8" cy="2.6" r="1.1"/><circle cx="3" cy="12" r="1.5"/><circle cx="8" cy="12" r="1.5"/><circle cx="13" cy="12" r="1.5"/>',
  // A square wave.
  instrument: '<path d="M1.5 11.5h2.5v-7h3.5v7H11v-7h3.5"/>',
  // A terminal prompt.
  serial: '<path d="m3 4 4 4-4 4M8.5 12H13"/>',
  // A socket with nothing in it.
  empty: '<rect x="3" y="5" width="10" height="6" rx="1"/>',
  // A USB plug.
  device: '<path d="M5.5 6V2h5v4M4 6h8v4.5A1.5 1.5 0 0 1 10.5 12h-5A1.5 1.5 0 0 1 4 10.5zM8 12v2.5"/>',
};

export function iconSvg(kind: IconKind): string {
  return `<svg viewBox="0 0 16 16" class="h-4 w-4" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${PATHS[kind]}</svg>`;
}
