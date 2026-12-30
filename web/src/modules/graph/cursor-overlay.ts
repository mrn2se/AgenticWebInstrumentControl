import type { TimeRange } from "../../render/types";
import { cursorPosition } from "./cursors";

/**
 * The two time cursors as lines over the plot. Plain elements like
 * [`CoverageOverlay`], so they work with every renderer; they never take the
 * pointer.
 */
export class CursorOverlay {
  private readonly lines: readonly HTMLElement[];

  constructor(private readonly host: HTMLElement) {
    this.lines = ["A", "B"].map((name) => {
      const line = document.createElement("div");
      line.hidden = true;
      line.className = "absolute inset-y-0 w-0 border-l border-awic-accent";
      const label = document.createElement("span");
      label.className = "absolute left-0.5 top-5 rounded bg-awic-bg-raised/85 px-1 text-[11px] font-semibold leading-4 text-awic-accent";
      label.textContent = name;
      line.append(label);
      host.append(line);
      return line;
    });
  }

  /** The plot area's distance from the host's edges, for a renderer that keeps margins. */
  setInsets(leftPx: number, rightPx: number): void {
    this.host.style.left = `${leftPx}px`;
    this.host.style.right = `${rightPx}px`;
  }

  render(times: readonly (number | null)[], view: TimeRange | null): void {
    this.lines.forEach((line, i) => {
      const position = cursorPosition(times[i] ?? null, view);
      line.hidden = position === null;
      if (position !== null) line.style.left = `${position}%`;
    });
  }
}
