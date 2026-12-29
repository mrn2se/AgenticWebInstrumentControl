import type { TimeRange } from "../../render/types";
import type { Coverage } from "./view-coverage";

export interface CoverageView extends Coverage {
  readonly view: TimeRange | null;
  /** Data is on its way: the bar at the top, and stripes over what is missing. */
  readonly busy: boolean;
  readonly note: string | null;
}

/** A marked stretch narrower than this gets no words. */
const MIN_TEXT_PX = 120;

const LABEL =
  "absolute bottom-6 rounded border border-awic-border bg-awic-bg-raised/85 px-1.5 py-0.5 text-[11px] leading-none text-awic-fg-muted empty:hidden";

/**
 * Draws [`Coverage`] over the plot as plain elements, so it works with every
 * renderer and the animations are CSS (still for `prefers-reduced-motion`,
 * see `styles/index.css`). It never takes the pointer.
 */
export class CoverageOverlay {
  private readonly bar: HTMLElement;
  private readonly regions: HTMLElement;
  private readonly before: HTMLElement;
  private readonly after: HTMLElement;
  private readonly note: HTMLElement;
  private drawn = "";

  constructor(private readonly host: HTMLElement) {
    host.innerHTML = `
      <div data-part="regions" class="absolute inset-0"></div>
      <div data-part="bar" hidden class="awic-loading-bar absolute inset-x-0 top-0 h-[3px] overflow-hidden"></div>
      <span data-part="before" class="${LABEL} left-8"></span>
      <span data-part="after" class="${LABEL} right-1"></span>
      <span data-part="note" class="${LABEL} left-1/2 -translate-x-1/2 whitespace-nowrap"></span>`;
    const part = (name: string): HTMLElement => host.querySelector<HTMLElement>(`[data-part="${name}"]`)!;
    this.regions = part("regions");
    this.bar = part("bar");
    this.before = part("before");
    this.after = part("after");
    this.note = part("note");
  }

  /** The plot area's distance from the host's edges, for a renderer that keeps margins. */
  setInsets(leftPx: number, rightPx: number): void {
    this.host.style.left = `${leftPx}px`;
    this.host.style.right = `${rightPx}px`;
  }

  render(state: CoverageView): void {
    // Called on every followed frame; mostly nothing changed.
    const key = JSON.stringify(state.missing.length || state.outside.length ? state : { ...state, view: null });
    if (key === this.drawn) return;
    this.drawn = key;
    this.bar.hidden = !state.busy;
    this.before.textContent = state.before ?? "";
    this.after.textContent = state.after ?? "";
    this.note.textContent = state.note ?? "";

    const wanted: Array<{ range: TimeRange; kind: "loading" | "empty" }> = [];
    if (state.busy) for (const range of state.missing) wanted.push({ range, kind: "loading" });
    for (const range of state.outside) wanted.push({ range, kind: "empty" });
    // Elements are reused, so that a drag does not restart their animation.
    while (this.regions.childElementCount > wanted.length) this.regions.lastElementChild!.remove();
    const view = state.view;
    wanted.forEach(({ range, kind }, i) => {
      const el = (this.regions.children[i] as HTMLElement | undefined) ?? this.regions.appendChild(document.createElement("div"));
      if (el.dataset.kind !== kind) {
        el.dataset.kind = kind;
        el.className = `absolute inset-y-0 flex items-center justify-center overflow-hidden whitespace-nowrap text-xs text-awic-fg-muted ${kind === "loading" ? "awic-loading-region" : "awic-empty-region"}`;
      }
      if (!view) return;
      const span = view.t1 - view.t0;
      // Cut-off words say less than the stripes alone.
      const fits = ((range.t1 - range.t0) / span) * this.host.clientWidth > MIN_TEXT_PX;
      const text = !fits ? "" : kind === "loading" ? "Loading…" : "Nothing recorded";
      if (el.textContent !== text) el.textContent = text;
      el.style.left = `${((range.t0 - view.t0) / span) * 100}%`;
      el.style.width = `${((range.t1 - range.t0) / span) * 100}%`;
    });
  }
}
