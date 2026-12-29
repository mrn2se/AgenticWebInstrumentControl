/**
 * How a choice looks, as opposed to an action (SPECIFICATION.md §11.3).
 *
 * An action (Start, Search, Snapshot) is a button of its own: raised, with a
 * border, filled with the accent color when it is the main one. A choice
 * between states (Single or Live, the theme, Text or Hex) is one sunken track
 * holding all its options, the chosen one outlined in the accent color and
 * never filled. The two used to share one look, so a chosen *Live* and a
 * *Start* waiting to be clicked were the same blue button.
 *
 * Tabs, which change what is on screen, are underlined text.
 *
 * Whole class strings, one color variant each: with two classes setting the
 * same property on one element, the compiled stylesheet's order decides.
 */

/** The track around the options of one choice. */
export const SEGMENT_TRACK = "inline-flex flex-none items-center gap-0.5 rounded-lg border border-awic-border bg-awic-bg p-0.5";

const SEGMENT_BASE =
  "rounded-md border font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-60";
const SEGMENT_SIZE = {
  normal: "px-2.5 py-0.5 text-sm",
  small: "px-1.5 py-0.5 text-xs md:px-2",
} as const;
const SEGMENT_ON = "border-awic-accent bg-awic-bg-raised text-awic-accent";
const SEGMENT_OFF = "border-transparent bg-transparent text-awic-fg-muted enabled:cursor-pointer enabled:hover:text-awic-fg";

export function segmentClass(active: boolean, size: keyof typeof SEGMENT_SIZE = "normal"): string {
  return `${SEGMENT_BASE} ${SEGMENT_SIZE[size]} ${active ? SEGMENT_ON : SEGMENT_OFF}`;
}

/** Marks one option of a choice as chosen or not, for the eye and for a screen reader. */
export function setSegment(button: HTMLElement, active: boolean, size: keyof typeof SEGMENT_SIZE = "normal"): void {
  button.className = segmentClass(active, size);
  button.setAttribute("aria-pressed", String(active));
}

const TAB_ON = "border-awic-accent text-awic-fg";
const TAB_OFF = "border-transparent text-awic-fg-muted hover:text-awic-fg";

/** The color half of a tab's classes; the caller adds padding and `border-b-2`. */
export function tabColors(active: boolean): string {
  return active ? TAB_ON : TAB_OFF;
}
