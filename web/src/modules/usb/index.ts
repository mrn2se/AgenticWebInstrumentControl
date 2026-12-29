import { SEGMENT_TRACK, setSegment } from "../../shell/controls";
import { AwicModule } from "../../shell/module";
import { registerModule } from "../../shell/registry";
import { requestModuleActivation } from "../../shell/activation";
import type { TerminalSourceInfo, UsbTreeResult } from "../../proto/types";
import { toErrorInfo } from "../../ws/errors";
import { describeCycle, describeInterface, detailRows, deviceFacts, deviceName } from "./device-view";
import { iconKind, iconSvg } from "./device-icon";
import { UsbTreeModel, treeLines, type PortRow, type TreeLines } from "./tree-model";
import { PortPowerTracker, portKey } from "./port-power";
import { toggleViewModel, type ToggleViewModel } from "./toggle-view";
import { PortProtectTracker } from "./port-protect";
import { lockChangeNeedsConfirmation, lockViewModel, protectedValueForChoice, type LockChoice } from "./lock-view";
import { serialSourceForDevice } from "./terminal-link";

const TAG = "awic-module-usb";

/** Width of one tree level, and of the icon column, whose middle carries the line to the rows below. */
const LEVEL = "relative w-7 flex-none sm:w-9";
const LINE = "absolute bg-awic-border";

const REASON_CLASS = "text-xs text-awic-fg-muted";
const ERROR_CLASS = "text-xs text-awic-danger";

const BUTTON_CLASS =
  "rounded-md border border-awic-border bg-awic-bg-raised px-2 py-0.5 text-xs enabled:hover:bg-awic-bg enabled:cursor-pointer disabled:cursor-not-allowed disabled:opacity-55";

/** The power switch: state is in the knob's position and the word as well as the color. */
const SWITCH_BASE = "flex w-[5.75rem] items-center gap-2 rounded-md px-1 py-0.5 text-xs font-semibold";
const TRACK_BASE = "flex h-5 w-9 shrink-0 items-center rounded-full border p-0.5 transition-colors";

/** The server answers a cycle after the off time (1 s) and up to 5 s of waiting for the device. */
const CYCLE_TIMEOUT_MS = 20_000;

/** Text and look of the power switch. */
function switchLook(toggle: ToggleViewModel): { text: string; track: string; knob: string } {
  if (toggle.pending) return { text: "Wait…", track: "border-awic-border bg-awic-bg-raised justify-center", knob: "bg-awic-fg-muted" };
  if (toggle.on === true) return { text: "On", track: "border-awic-ok bg-awic-ok justify-end", knob: "bg-awic-bg-raised" };
  if (toggle.on === false) return { text: "Off", track: "border-awic-fg-muted bg-awic-bg justify-start", knob: "bg-awic-fg-muted" };
  return { text: "Unknown", track: "border-awic-warn border-dashed bg-awic-warn-bg justify-center", knob: "bg-awic-warn" };
}

/**
 * Device-tree module (SPECIFICATION.md §4, §11; requirement N-1). Renders
 * the hub topology from `usb.tree`, offers per-port power toggles that wait
 * for server confirmation before changing what they show, and stays live
 * across hot-plug via `usb.changed` (the bus) and `device.*` (the registry).
 *
 * The tree and the toggle logic are deliberately pure (`tree-model.ts`,
 * `port-power.ts`, `toggle-view.ts`) and unit-tested there; this file is the
 * thin DOM layer wiring them to `ModuleContext`, plus the specifics that are
 * genuinely about presentation (indentation, labels, click handling).
 */
class UsbTreeModule extends AwicModule {
  private readonly model = new UsbTreeModel();
  private readonly power = new PortPowerTracker();
  private readonly protect = new PortProtectTracker();
  private readonly rowElements = new Map<string, HTMLLIElement>();
  private readonly busHeaders = new Map<number, HTMLLIElement>();
  /** What each row was last drawn from: an unchanged row is left alone, so
   * an event elsewhere on the bus never disturbs a half-typed name. */
  private readonly drawn = new Map<string, string>();
  /** Rows whose details are open. */
  private readonly opened = new Set<string>();
  /** Outcome of the last power cycle, or the error of the last naming, by port. */
  private readonly notes = new Map<string, { text: string; error: boolean }>();
  /** Names typed but not saved yet, by row key. */
  private readonly drafts = new Map<string, string>();

  // Assigned in `onInit()`, not the constructor: a custom element's
  // constructor must not leave `this` with attributes or children once
  // `document.createElement` returns, which setting `className`/`innerHTML`
  // here would do (see `shell/module.ts`). `onInit()` runs after
  // construction completes and before this module is ever shown, so it is
  // the right place to build this module's light DOM.
  private listEl!: HTMLUListElement;
  private statusEl!: HTMLElement;

  private unsubscribeStore: (() => void) | null = null;
  private unsubscribeEvents: (() => void) | null = null;
  private unsubscribeConnection: (() => void) | null = null;

  private lastResult: UsbTreeResult | null = null;
  private loadError: string | null = null;
  private refreshing = false;
  private refreshQueued = false;

  /** Terminal sources, refetched alongside the tree, so the terminal icon
   * (SPEC §11.2.1) can be shown against whichever port has a serial
   * interface right now. */
  private terminalSources: readonly TerminalSourceInfo[] = [];

  protected override onInit(): void {
    // `min-h-0`: as a flex child its minimum height is otherwise its
    // content's, and a tall tree grew the page instead of scrolling here.
    this.className = "block min-h-0 flex-1 overflow-auto p-4 md:p-6";
    this.innerHTML = `
      <!-- As wide as a row needs: across a whole wide window the switches
           ended up a hand's breadth from the names they belong to. -->
      <div class="mx-auto max-w-4xl">
      <div class="mb-3 flex items-center justify-between gap-4">
        <h2 class="text-xl font-semibold">USB devices</h2>
        <button id="refresh" type="button" class="rounded-md border border-awic-border bg-awic-bg-raised px-3 py-1.5 text-sm hover:bg-awic-bg">Refresh</button>
      </div>
      <p id="usb-status" hidden class="mb-3 rounded-md bg-awic-danger-bg px-3 py-2 text-sm text-awic-danger"></p>
      <ul id="tree" class="m-0 list-none overflow-hidden rounded-lg border border-awic-border bg-awic-bg-raised p-0 empty:hidden"></ul>
      </div>
    `;
    this.listEl = this.requireEl<HTMLUListElement>("#tree");
    this.statusEl = this.requireEl("#usb-status");
    this.requireEl("#refresh").addEventListener("click", () => this.requestRefresh());
  }

  override activate(): void {
    this.unsubscribeStore = this.ctx.store.subscribe(() => this.reapplyOverlay());
    this.unsubscribeEvents = this.ctx.ws.events.on((event) => {
      // `usb.changed` is the physical bus (any device, incl. an FX2 instrument
      // re-enumerating after power-on, or a port's protection changing —
      // change: "protection", SPEC §4.4); `device.*` is the instrument
      // registry. Either can change what the tree should show. The lock
      // control never applies a protection change itself (§11): this
      // re-fetch is what actually moves a row after usb.protect settles.
      if (
        event.event === "usb.changed" ||
        event.event === "device.added" ||
        event.event === "device.removed" ||
        event.event === "device.state"
      ) {
        this.requestRefresh();
      }
      if (event.event === "term.sources") {
        this.refreshTerminalSources();
      }
    });
    this.unsubscribeConnection = this.ctx.ws.connectionState.on((state) => {
      if (state === "connected") {
        this.requestRefresh();
        this.refreshTerminalSources();
      }
    });
    this.requestRefresh();
    this.refreshTerminalSources();
  }

  /** Best-effort: a device with a terminal icon simply doesn't get one if
   * this fails (e.g. the WS is briefly reconnecting) — never a hard error
   * on top of the tree's own status line. */
  private refreshTerminalSources(): void {
    this.ctx.ws.send("term.sources", {}).then(
      (result) => {
        this.terminalSources = result.sources;
        this.reapplyOverlay();
      },
      () => {},
    );
  }

  override deactivate(): void {
    this.unsubscribeStore?.();
    this.unsubscribeStore = null;
    this.unsubscribeEvents?.();
    this.unsubscribeEvents = null;
    this.unsubscribeConnection?.();
    this.unsubscribeConnection = null;
  }

  /** Fetches a fresh, authoritative tree. Coalesces overlapping calls into one in-flight request. */
  private requestRefresh(): void {
    if (this.refreshing) {
      this.refreshQueued = true;
      return;
    }
    this.refreshing = true;
    this.ctx.ws
      .send("usb.tree", {})
      .then((result) => {
        this.loadError = null;
        this.lastResult = result;
        this.applyTree(result);
      })
      .catch((err: unknown) => {
        this.loadError = toErrorInfo(err).msg;
        this.renderStatus();
      })
      .finally(() => {
        this.refreshing = false;
        if (this.refreshQueued) {
          this.refreshQueued = false;
          this.requestRefresh();
        }
      });
  }

  private applyTree(result: UsbTreeResult): void {
    const devices = this.ctx.store.get().devices;
    const outcome = this.model.apply(result, devices);
    this.renderRows(outcome.rows, outcome.removedKeys);
    this.renderStatus();
  }

  /** Re-renders from the last-known tree with a fresh device-state overlay — no network round trip. */
  private reapplyOverlay(): void {
    if (!this.lastResult) return;
    this.applyTree(this.lastResult);
  }

  private handleToggle(row: PortRow): void {
    // The server's response (via a fresh usb.tree) is the sole source of
    // truth for what the port actually does next; only "pending" shows now.
    this.runPower(row, (hub, port) => this.ctx.ws.send("usb.power", { hub, port, on: !(row.power ?? false) }).then(() => null));
  }

  /** Off, a second's pause, on: in one server call, so nothing here can leave the port off halfway. */
  private handleCycle(row: PortRow): void {
    this.runPower(row, (hub, port) => this.ctx.ws.send("usb.cycle", { hub, port }, CYCLE_TIMEOUT_MS).then(describeCycle));
  }

  /** Runs one power request at a time on a port; `request` answers the note to show, if any. */
  private runPower(row: PortRow, request: (hub: string, port: number) => Promise<string | null>): void {
    if (!row.switchable || row.parentHub === null || row.portNumber === null) return;
    const key = portKey(row.parentHub, row.portNumber);
    if (this.power.get(key).phase === "pending") return;
    this.notes.delete(key);
    this.power.begin(key);
    this.reapplyOverlay();

    request(row.parentHub, row.portNumber)
      .then(
        (note) => {
          this.power.resolve(key);
          if (note) this.notes.set(key, { text: note, error: false });
        },
        (err: unknown) => this.power.fail(key, toErrorInfo(err)),
      )
      .finally(() => {
        this.reapplyOverlay();
        // After a failure too: a cycle that failed halfway has left the port off.
        this.requestRefresh();
      });
  }

  /** Names a port and marks it as the device under test (`usb.label`). */
  private handleLabel(row: PortRow, label: string | null, dut: boolean): void {
    if (row.parentHub === null || row.portNumber === null) return;
    const key = portKey(row.parentHub, row.portNumber);
    this.notes.delete(key);
    this.ctx.ws.send("usb.label", { hub: row.parentHub, port: row.portNumber, label, dut }).then(
      () => {
        this.drafts.delete(row.key);
        this.drawn.delete(row.key);
        this.requestRefresh();
      },
      (err: unknown) => {
        const { code, msg } = toErrorInfo(err);
        this.notes.set(key, { text: `${code}: ${msg}`, error: true });
        this.drawn.delete(row.key);
        this.reapplyOverlay();
      },
    );
  }

  /**
   * Sends `usb.protect` for a lock-control click. Server-authoritative, same
   * discipline as `handleToggle`: only the tracker's pending flag changes
   * here, never `row.protected`/`row.userChoice` — the tree re-fetch after
   * the response (and, in general, the server's `usb.changed` /
   * `change: "protection"` event) is what actually moves the row.
   *
   * Unlocking a port the rule protects automatically must be confirmed
   * first (task brief §2) — the one guardrail against a single click cutting
   * a hub or keyboard from the UI.
   */
  private handleLock(row: PortRow, hub: string, port: number, choice: LockChoice): void {
    if (lockChangeNeedsConfirmation(row, choice)) {
      // The rule's own reason — the actual risk — not the current state,
      // which for a port the user locked first would only say "locked".
      const reason = row.derivedProtection ?? "this port is protected by default";
      const confirmed = window.confirm(
        `Unlock port ${port} on ${hub}?\n\nProtected by default: ${reason}.\n\nUnlocking allows switching this port's power off.`,
      );
      if (!confirmed) return;
    }

    const key = portKey(hub, port);
    this.protect.begin(key);
    this.reapplyOverlay();

    this.ctx.ws.send("usb.protect", { hub, port, protected: protectedValueForChoice(choice) }).then(
      () => {
        this.protect.resolve(key);
        this.requestRefresh();
      },
      (err: unknown) => {
        this.protect.fail(key, toErrorInfo(err));
        this.reapplyOverlay();
      },
    );
  }

  private renderStatus(): void {
    if (this.loadError) {
      this.statusEl.hidden = false;
      this.statusEl.textContent = `Could not load the USB tree: ${this.loadError}`;
    } else {
      this.statusEl.hidden = true;
      this.statusEl.textContent = "";
    }
  }

  private renderRows(rows: readonly PortRow[], removedKeys: readonly string[]): void {
    for (const key of removedKeys) {
      this.rowElements.get(key)?.remove();
      this.rowElements.delete(key);
      this.drawn.delete(key);
    }

    const usedBuses = new Set<number>();
    let lastBus: number | null = null;
    // Moving an element, even onto its own place, takes the keyboard focus
    // away from what is inside it: only move what is out of order.
    let next: ChildNode | null = this.listEl.firstChild;
    const place = (el: HTMLElement): void => {
      if (el === next) next = el.nextSibling;
      else this.listEl.insertBefore(el, next);
    };

    const lines = treeLines(rows.map((row) => row.depth));
    for (const [index, row] of rows.entries()) {
      if (row.depth === 0 && row.bus !== lastBus) {
        lastBus = row.bus;
        usedBuses.add(row.bus);
        let header = this.busHeaders.get(row.bus);
        if (!header) {
          header = document.createElement("li");
          header.className = 
            "border-b border-awic-border bg-awic-bg px-3 py-1.5 text-xs font-semibold uppercase tracking-wide text-awic-fg-muted not-first:border-t";
          this.busHeaders.set(row.bus, header);
        }
        header.textContent = `Bus ${String(row.bus).padStart(3, "0")}`;
        place(header);
      }

      let li = this.rowElements.get(row.key);
      if (!li) {
        li = document.createElement("li");
        this.rowElements.set(row.key, li);
      }
      this.renderRow(li, row, lines[index]!);
      place(li);
    }

    for (const [bus, header] of this.busHeaders) {
      if (!usedBuses.has(bus)) {
        header.remove();
        this.busHeaders.delete(bus);
      }
    }
  }

  private renderRow(li: HTMLLIElement, row: PortRow, lines: TreeLines): void {
    // The depth-0 root row has no `UsbPort` behind it (the real root-hub
    // port isn't modeled on the wire), so there is nothing to switch.
    const key = row.hasToggle && row.parentHub !== null && row.portNumber !== null ? portKey(row.parentHub, row.portNumber) : null;
    const note = key ? this.notes.get(key) : undefined;
    const terminalSource = row.empty ? undefined : serialSourceForDevice(this.terminalSources, row.key);
    const open = this.opened.has(row.key);

    const drawn = JSON.stringify([row, key && this.power.get(key), key && this.protect.get(key), note, terminalSource, open, lines]);
    if (this.drawn.get(row.key) === drawn) return;
    this.drawn.set(row.key, drawn);
    const focused = li.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.focus : undefined;

    li.className = "flex items-stretch pr-3 pl-1 text-sm hover:bg-awic-bg/60";
    li.dataset.key = row.key;

    const line = this.div("flex flex-wrap items-center gap-x-3 gap-y-1");
    line.append(this.renderIdentity(row));
    const actions = this.div("ml-auto flex items-center gap-2");
    if (terminalSource) actions.append(this.renderTerminalButton(terminalSource));
    const messages = this.div("flex flex-wrap items-center gap-2");
    if (key) {
      const toggle = toggleViewModel(row, this.power.get(key));
      // Where the hub cannot switch the port there is no control, only the reason below.
      if (row.powerSwitchable) actions.append(this.renderCycleButton(row, toggle), this.renderSwitch(row, toggle));
      if (toggle.reason) messages.append(this.span(REASON_CLASS, row.protected && row.powerSwitchable ? `Protected: ${toggle.reason}` : toggle.reason));
      if (row.protected && row.powerSwitchable) messages.append(this.renderUnlockButton(row));
      if (toggle.errorMessage) messages.append(this.span(ERROR_CLASS, toggle.errorMessage));
      const lockError = lockViewModel(row, this.protect.get(key)).errorMessage;
      if (lockError) messages.append(this.span(ERROR_CLASS, lockError));
      if (note) messages.append(this.span(note.error ? ERROR_CLASS : REASON_CLASS, note.text));
    } else if (!row.isHub) {
      messages.append(this.span(REASON_CLASS, "plugged into the computer itself, which AWIC does not switch"));
    }
    messages.setAttribute("role", "status");
    actions.append(this.renderDisclosure(row, open));
    line.append(actions);
    const body = this.div("min-w-0 flex-1 py-2 pl-1.5");
    body.append(line);
    if (messages.childElementCount > 0) body.append(messages);
    if (open) body.append(this.renderDetails(row));
    li.replaceChildren(...this.renderLines(row, lines), body);

    if (focused) li.querySelector<HTMLElement>(`[data-focus="${focused}"]`)?.focus();
  }

  /**
   * The tree in front of a row: a column per level with the connecting
   * lines, then the row's icon. The columns are as high as the row, details
   * included, so the lines of neighbouring rows meet.
   */
  private renderLines(row: PortRow, lines: TreeLines): HTMLElement[] {
    const columns = lines.through.map((goesOn) => {
      const column = this.div(LEVEL);
      if (goesOn) column.append(this.div(`${LINE} inset-y-0 left-1/2 w-px`));
      return column;
    });
    if (row.depth > 0) {
      const elbow = this.div(LEVEL);
      // 1.375rem: the middle of the icon.
      elbow.append(
        this.div(`${LINE} top-0 left-1/2 w-px ${lines.last ? "h-[1.375rem]" : "bottom-0"}`),
        this.div(`${LINE} top-[1.375rem] right-0 left-1/2 h-px`),
      );
      columns.push(elbow);
    }
    const kind = iconKind(row);
    const look = {
      hub: "border-awic-border bg-awic-bg text-awic-fg",
      instrument: "border-awic-accent bg-awic-bg-raised text-awic-accent",
      serial: "border-awic-border bg-awic-bg text-awic-ok",
      device: "border-awic-border bg-awic-bg text-awic-fg-muted",
      empty: "border-dashed border-awic-border bg-awic-bg-raised text-awic-border",
    }[kind];
    const holder = this.div(LEVEL);
    if (lines.parent) holder.append(this.div(`${LINE} top-[1.375rem] bottom-0 left-1/2 w-px`));
    const icon = this.div(`absolute top-2 left-1/2 grid h-7 w-7 -translate-x-1/2 place-items-center rounded-md border ${look}`);
    icon.innerHTML = iconSvg(kind);
    holder.append(icon);
    columns.push(holder);
    return columns;
  }

  private renderDisclosure(row: PortRow, open: boolean): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.focus = "details";
    button.className = "w-5 cursor-pointer rounded text-center text-awic-fg-muted hover:bg-awic-bg hover:text-awic-fg";
    button.textContent = open ? "▾" : "▸";
    button.setAttribute("aria-expanded", String(open));
    button.setAttribute("aria-label", `Details of ${this.positionOf(row)}`);
    button.addEventListener("click", () => {
      if (!this.opened.delete(row.key)) this.opened.add(row.key);
      this.reapplyOverlay();
    });
    return button;
  }

  /** The row in words, for controls whose visible text does not say which port they act on. */
  private positionOf(row: PortRow): string {
    const name = row.label ?? deviceName(row);
    return row.portNumber === null ? name : `port ${row.portNumber} of ${row.parentHub} (${name})`;
  }

  private renderIdentity(row: PortRow): HTMLElement {
    const block = this.div("min-w-0 flex-1 basis-64");
    const title = this.div("flex flex-wrap items-center gap-x-2 gap-y-1");
    if (row.portNumber !== null) title.append(this.span("text-xs text-awic-fg-muted tabular-nums", `Port ${row.portNumber}`));
    if (row.dut) title.append(this.span("rounded bg-awic-warn-bg px-1.5 text-xs font-semibold text-awic-warn", "DUT"));
    // A port's given name comes before the device: it is meant to be read
    // before the port is switched (live test F-08).
    if (row.label) title.append(this.span("font-semibold", row.label));
    const name = deviceName(row);
    title.append(this.span(row.empty ? "italic text-awic-fg-muted" : row.label ? "" : "font-medium", name));
    if (row.kind && row.kind !== name) {
      const look = row.isInstrument ? "border-awic-accent text-awic-accent" : "border-awic-border text-awic-fg-muted";
      title.append(this.span(`rounded-full border px-2 text-xs ${look}`, row.kind));
    }
    if (row.deviceState && row.deviceState !== "ready") title.append(this.span(REASON_CLASS, `[${row.deviceState}]`));
    block.append(title);
    const facts = deviceFacts(row);
    if (facts.length > 0) block.append(this.div("text-xs text-awic-fg-muted", facts.join(" · ")));
    return block;
  }

  /** The opened part of a row: what else is known, and the port's settings. */
  private renderDetails(row: PortRow): HTMLElement {
    const panel = this.div("mt-2 grid gap-3 rounded-md border border-awic-border bg-awic-bg p-3 text-xs");
    const list = document.createElement("dl");
    list.className = "grid grid-cols-[auto_1fr] gap-x-4 gap-y-1";
    const add = (name: string, lines: readonly string[]): void => {
      const dt = document.createElement("dt");
      dt.className = "text-awic-fg-muted";
      dt.textContent = name;
      const dd = document.createElement("dd");
      dd.className = "font-mono break-words select-text";
      dd.append(...lines.map((text) => this.div("", text)));
      list.append(dt, dd);
    };
    for (const [name, value] of detailRows(row)) add(name, [value]);
    const interfaces = row.details?.interfaces ?? [];
    if (interfaces.length > 0) add("Interfaces", interfaces.map(describeInterface));
    panel.append(list);
    if (row.hasToggle && row.parentHub !== null && row.portNumber !== null) {
      panel.append(this.renderLabelForm(row));
      // Every power-switchable port gets a lock control, independent of
      // whether it happens to be protected right now.
      if (row.powerSwitchable) panel.append(this.renderLockControl(row, row.parentHub, row.portNumber));
    }
    return panel;
  }

  private renderLabelForm(row: PortRow): HTMLElement {
    const form = document.createElement("form");
    form.className = "flex flex-wrap items-center gap-2";
    const input = document.createElement("input");
    input.type = "text";
    input.maxLength = 80;
    input.dataset.focus = "label";
    input.className = "w-56 rounded-md border border-awic-border bg-awic-bg-raised px-2 py-1";
    input.placeholder = "e.g. Sensor board";
    input.value = this.drafts.get(row.key) ?? row.label ?? "";
    input.addEventListener("input", () => this.drafts.set(row.key, input.value));
    const name = document.createElement("label");
    name.className = "flex items-center gap-2 text-awic-fg-muted";
    name.append("Port name", input);
    const dut = document.createElement("input");
    dut.type = "checkbox";
    dut.dataset.focus = "dut";
    dut.checked = row.dut;
    const mark = document.createElement("label");
    mark.className = "flex items-center gap-1.5";
    mark.append(dut, "Device under test");
    const save = (): void => this.handleLabel(row, input.value.trim() || null, dut.checked);
    dut.addEventListener("change", save);
    const button = document.createElement("button");
    button.type = "submit";
    button.dataset.focus = "save";
    button.className = BUTTON_CLASS;
    button.textContent = "Save name";
    form.append(name, button, mark);
    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      save();
    });
    return form;
  }

  /** SPEC §11.2.1: a terminal icon on a port whose device has a serial
   * source — clicking it switches to the Terminal tab and opens that source
   * (`shell/activation.ts`'s cross-module channel). */
  private renderTerminalButton(source: TerminalSourceInfo): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.focus = "terminal";
    button.className = BUTTON_CLASS;
    button.textContent = ">_";
    button.title = source.available ? `Open terminal: ${source.label}` : (source.unavailable_reason ?? "unavailable");
    button.disabled = !source.available;
    button.addEventListener("click", (ev) => {
      ev.stopPropagation();
      requestModuleActivation("terminal", source.source);
    });
    return button;
  }

  private renderLockControl(row: PortRow, hub: string, port: number): HTMLElement {
    const view = lockViewModel(row, this.protect.get(portKey(hub, port)));
    const wrapper = document.createElement("span");
    wrapper.className = "inline-flex flex-wrap items-center gap-2";
    wrapper.append(this.span("text-awic-fg-muted", "Power switching"));

    const segmented = document.createElement("span");
    segmented.className = SEGMENT_TRACK;

    const options: Array<{ choice: LockChoice; label: string }> = [
      { choice: "automatic", label: "Automatic" },
      { choice: "locked", label: "Locked" },
      { choice: "unlocked", label: "Unlocked" },
    ];
    for (const { choice, label } of options) {
      const button = document.createElement("button");
      button.type = "button";
      const active = choice === view.choice;
      setSegment(button, active, "small");
      button.textContent = label;
      button.dataset.focus = `lock-${choice}`;
      // The chosen one is not disabled, which would grey it out as if it did
      // not apply; clicking it changes nothing.
      button.disabled = view.pending;
      if (!active) button.addEventListener("click", () => this.handleLock(row, hub, port, choice));
      segmented.appendChild(button);
    }
    wrapper.appendChild(segmented);

    return wrapper;
  }

  /** On a protected row, the way out: back to a free port, asking first where the rule protects it. */
  private renderUnlockButton(row: PortRow): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.focus = "unlock";
    button.className = BUTTON_CLASS;
    button.textContent = row.derivedProtection === null ? "Unlock" : "Unlock…";
    button.disabled = this.protect.get(portKey(row.parentHub!, row.portNumber!)).phase === "pending";
    // A port only the user locked goes back to the rule, so a keyboard
    // plugged into it later is protected again.
    const choice: LockChoice = row.derivedProtection === null ? "automatic" : "unlocked";
    button.addEventListener("click", () => this.handleLock(row, row.parentHub!, row.portNumber!, choice));
    return button;
  }

  private renderCycleButton(row: PortRow, toggle: ToggleViewModel): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.focus = "cycle";
    button.className = `${BUTTON_CLASS} aria-disabled:cursor-wait aria-disabled:opacity-55`;
    button.textContent = "Power-cycle";
    button.title = "Switch this port off for one second, then on again";
    button.setAttribute("aria-label", `Power-cycle ${this.positionOf(row)}`);
    button.disabled = !toggle.enabled || toggle.on === false;
    // Not `disabled` while waiting: that would drop the keyboard focus.
    if (toggle.pending) button.setAttribute("aria-disabled", "true");
    button.addEventListener("click", () => this.handleCycle(row));
    return button;
  }

  private renderSwitch(row: PortRow, toggle: ToggleViewModel): HTMLButtonElement {
    const look = switchLook(toggle);
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.focus = "power";
    button.className = `${SWITCH_BASE} ${toggle.pending ? "cursor-wait" : toggle.enabled ? "cursor-pointer" : "cursor-not-allowed opacity-55"}`;
    button.setAttribute("role", "switch");
    button.setAttribute("aria-checked", String(toggle.on === true));
    button.setAttribute("aria-label", `Power of ${this.positionOf(row)}${toggle.on === null ? ", state unknown" : ""}`);
    button.disabled = !toggle.enabled;
    if (toggle.pending) button.setAttribute("aria-disabled", "true");
    if (toggle.reason) button.title = toggle.reason;
    const track = this.span(`${TRACK_BASE} ${look.track}`, "");
    track.append(this.span(`h-3.5 w-3.5 rounded-full ${look.knob}`, ""));
    button.append(track, look.text);
    button.addEventListener("click", () => this.handleToggle(row));
    return button;
  }

  private div(className: string, text?: string): HTMLDivElement {
    const el = document.createElement("div");
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  private span(className: string, text: string): HTMLSpanElement {
    const el = document.createElement("span");
    el.className = className;
    el.textContent = text;
    return el;
  }
}

customElements.define(TAG, UsbTreeModule);

registerModule({
  id: "usb",
  title: "USB",
  factory: () => document.createElement(TAG) as UsbTreeModule,
});
