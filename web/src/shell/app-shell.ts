import type { ModuleContext } from "./context";
import { listModules } from "./registry";
import type { AwicModule } from "./module";
import { type ErrorEntry, dismissError } from "../store/state";
import type { ConnectionState } from "../ws/client";
import type { ThemeChoice } from "./theme";
import { activationRequests } from "./activation";
import { SEGMENT_TRACK, setSegment, tabColors } from "./controls";
import { REPO_URL, WEB_BUILD, type ServerBuild, describeBuild, noticeLinks } from "../build-info";

const STATUS_LABEL: Record<ConnectionState, string> = {
  connecting: "Connecting…",
  connected: "Connected",
  reconnecting: "Reconnecting…",
  offline: "Offline",
};

const STATUS_DOT_CLASS: Record<ConnectionState, string> = {
  connected: "bg-awic-ok",
  connecting: "bg-awic-accent",
  reconnecting: "bg-awic-accent",
  offline: "bg-awic-danger",
};

const TAB_BASE = "flex-none whitespace-nowrap border-b-2 px-1.5 py-1.5 text-sm font-medium transition-colors md:px-3";

const LINK = "text-awic-accent underline hover:opacity-80";

const BUTTON = "rounded-md border border-awic-border bg-awic-bg-raised px-2 py-1 text-xs font-medium hover:bg-awic-bg";

/** Error banners on screen at once: each one pushes the page down. */
const MAX_BANNERS = 3;

/**
 * The application shell: tab navigation over registered modules, a
 * connection-state indicator, and a visible error surface for
 * `{ ok: false, error }` responses and other client-surfaced errors
 * (SPECIFICATION.md §11). Light DOM (SPEC §11, see `shell/module.ts`) — its
 * own markup and the modules it mounts all share the one Tailwind
 * stylesheet.
 */
export class AppShell extends HTMLElement {
  // Assigned in `build()`, not the constructor: the Custom Elements spec
  // forbids a constructor from leaving the element with any attributes or
  // children once `document.createElement` returns — exactly what setting
  // `className`/`innerHTML` on `this` would do here (this is *why* the
  // original shadow-DOM version could build in its constructor: shadow-root
  // content isn't "this element's children" at all). `!` asserts they are
  // definitely assigned by the time anything else runs, since `build()` is
  // always the first thing `setContext()` does.
  private tabsEl!: HTMLElement;
  private contentEl!: HTMLElement;
  private statusEl!: HTMLElement;
  private statusDotEl!: HTMLElement;
  private statusLabelEl!: HTMLElement;
  private errorsEl!: HTMLElement;
  private renderedErrors: readonly ErrorEntry[] | null = null;
  private themeSwitchEl!: HTMLElement;

  private ctx: ModuleContext | null = null;
  private readonly mounted = new Map<string, AwicModule>();
  private activeId: string | null = null;
  private readonly unsubscribers: Array<() => void> = [];

  constructor() {
    super();
  }

  /** Builds the shell's own light DOM. See the field comments above for why this cannot run in the constructor. */
  private build(): void {
    this.className = "flex min-h-0 flex-1 flex-col";
    this.innerHTML = `
      <!-- On a narrow window the status and the theme switch give way first
           (the dot alone, one-letter theme buttons), so every tab stays in
           view instead of scrolling behind the bar. -->
      <header class="flex items-center gap-2 border-b border-awic-border bg-awic-bg-raised px-3 py-2 md:gap-4 md:px-4">
        <button id="about-open" type="button" class="flex-none rounded-md px-1 font-semibold tracking-wide hover:bg-awic-bg" title="About AWIC" aria-haspopup="dialog">AWIC</button>
        <nav id="tabs" class="flex min-w-0 flex-1 gap-1 overflow-x-auto"></nav>
        <span id="status" class="flex flex-none items-center gap-1.5 whitespace-nowrap text-sm text-awic-fg-muted">
          <span id="status-dot" class="h-2.5 w-2.5 rounded-full bg-awic-fg-muted"></span>
          <span id="status-label" class="hidden md:inline"></span>
        </span>
        <div id="theme-switch" class="${SEGMENT_TRACK}" role="group" aria-label="Theme"></div>
      </header>
      <div id="errors" role="log" aria-live="polite" aria-label="Errors" class="flex flex-col gap-1 px-4 py-2 empty:hidden"></div>
      <main id="content" class="flex min-h-0 flex-1 flex-col"></main>
      <dialog id="about" aria-labelledby="about-title" class="m-auto w-[min(32rem,calc(100vw-2rem))] rounded-lg border border-awic-border bg-awic-bg-raised p-0 text-awic-fg backdrop:bg-black/50">
        <div class="p-5">
        <h2 id="about-title" class="m-0 mb-3 text-lg font-semibold">AWIC — Agentic Web Instrument Control</h2>
        <p class="m-0 mb-3 text-sm">
          A bench server for USB oscilloscopes and logic analyzers: capture, measure and decode in the
          browser, and let an AI agent use the same instruments through MCP — or any VISA client through SCPI.
        </p>
        <p class="m-0 mb-3 text-sm">
          Source code and documentation:
          <a class="${LINK}" href="${REPO_URL}" target="_blank" rel="noopener noreferrer">${REPO_URL.replace("https://", "")}</a>
        </p>
        <p class="m-0 mb-3 text-sm">
          Questions, ideas or problems? Please start a thread in the
          <a class="${LINK}" href="${REPO_URL}/discussions" target="_blank" rel="noopener noreferrer">GitHub Discussions</a>.
        </p>
        <dl class="m-0 mb-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-sm">
          <dt class="text-awic-fg-muted">Web UI</dt><dd id="about-web" class="m-0 font-mono text-xs leading-5"></dd>
          <dt class="text-awic-fg-muted">Server</dt><dd id="about-server" class="m-0 font-mono text-xs leading-5"></dd>
        </dl>
        <p id="about-notices" class="m-0 mb-4 flex flex-wrap gap-x-4 text-sm"></p>
        <div class="flex justify-end">
          <button id="about-close" type="button" class="${BUTTON}">Close</button>
        </div>
        </div>
      </dialog>
    `;
    this.tabsEl = this.requireEl("#tabs");
    this.contentEl = this.requireEl("#content");
    this.statusEl = this.requireEl("#status");
    this.statusDotEl = this.requireEl("#status-dot");
    this.statusLabelEl = this.requireEl("#status-label");
    this.errorsEl = this.requireEl("#errors");
    this.themeSwitchEl = this.requireEl("#theme-switch");

    // The About dialog: a native <dialog>, so Escape and focus handling come
    // for free. Its content fills it edge to edge, so a click whose target is
    // the dialog itself landed on the backdrop, and closes it.
    const about = this.requireEl<HTMLDialogElement>("#about");
    this.requireEl("#about-open").addEventListener("click", () => {
      void this.refreshAbout();
      about.showModal();
    });
    this.requireEl("#about-close").addEventListener("click", () => about.close());
    about.addEventListener("click", (e) => {
      if (e.target === about) about.close();
    });
  }

  /**
   * Fills the About dialog's versions and license links. The server's build
   * comes from `/api/health` each time it opens (the server may have been
   * upgraded under an open page); without one (the demo) or if it does not
   * answer, the links fall back to what the web bundle knows.
   */
  private async refreshAbout(): Promise<void> {
    const hosted = import.meta.env.MODE === "pages";
    const webEl = this.requireEl("#about-web");
    const serverEl = this.requireEl("#about-server");
    webEl.textContent = describeBuild(WEB_BUILD);

    let server: ServerBuild | null = null;
    const url = this.ctx?.backend.resourceUrl("/api/health") ?? null;
    if (url === null) {
      serverEl.textContent = "none (simulated bench in this browser)";
    } else {
      serverEl.textContent = "…";
      try {
        const res = await fetch(url, { cache: "no-store" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        server = (await res.json()) as ServerBuild;
        serverEl.textContent = describeBuild({
          // A non-release server's crate version is a placeholder: say `dev`, as for the web UI.
          release: server.release ?? null,
          commit: server.commit ?? null,
          buildDate: server.build_date ?? null,
        });
      } catch {
        serverEl.textContent = "unknown (no answer from /api/health)";
      }
    }

    const notices = this.requireEl("#about-notices");
    notices.replaceChildren(
      ...noticeLinks({ hosted, web: WEB_BUILD, server }).map(({ label, href }) => {
        const a = document.createElement("a");
        a.className = LINK;
        a.href = href;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        a.textContent = label;
        return a;
      }),
    );
  }

  /**
   * Wires the shell to the shared context and renders the first tab. Split
   * out from the constructor because custom elements must have zero-arg
   * constructors — and, in light DOM, must not populate their own content
   * until after construction (see the field comments above); call this once,
   * before appending the element to the DOM.
   */
  setContext(ctx: ModuleContext): void {
    this.build();
    this.ctx = ctx;
    this.renderTabs();
    this.unsubscribers.push(ctx.store.subscribe((state) => this.renderStatus(state.connection)));
    this.unsubscribers.push(ctx.store.subscribe((state) => this.renderErrors(state.errors)));
    this.renderThemeSwitch(ctx);
    // Cross-module "jump to this tab, and here's a hint" — the USB tree's
    // terminal icon switches to the Terminal tab and opens a specific
    // source (shell/activation.ts).
    this.unsubscribers.push(activationRequests.on((req) => this.activateTab(req.moduleId, req.detail)));

    const first = listModules()[0];
    if (first) this.activateTab(first.id);

    // Tabs that only some servers have a use for ask on every connect.
    this.unsubscribers.push(
      ctx.ws.connectionState.on((state) => {
        if (state === "connected") this.probeAvailability(ctx);
      }),
    );
    this.probeAvailability(ctx);
  }

  private probeAvailability(ctx: ModuleContext): void {
    for (const descriptor of listModules()) {
      const available = descriptor.available;
      if (!available) continue;
      available(ctx).then(
        (yes) => this.setTabVisible(descriptor.id, yes),
        () => this.setTabVisible(descriptor.id, false),
      );
    }
  }

  private setTabVisible(id: string, visible: boolean): void {
    const button = this.tabsEl.querySelector<HTMLButtonElement>(`button[data-module-id="${id}"]`);
    if (button) button.hidden = !visible;
    if (!visible && this.activeId === id) {
      const first = listModules().find((m) => !m.available);
      if (first) this.activateTab(first.id);
    }
  }

  disconnectedCallback(): void {
    for (const unsubscribe of this.unsubscribers.splice(0)) unsubscribe();
  }

  private requireEl<T extends HTMLElement = HTMLElement>(selector: string): T {
    const el = this.querySelector<T>(selector);
    if (!el) throw new Error(`app-shell: missing ${selector}`);
    return el;
  }

  private renderTabs(): void {
    this.tabsEl.replaceChildren();
    const modules = listModules();
    if (modules.length === 0) return;
    for (const descriptor of modules) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = `${TAB_BASE} ${tabColors(false)}`;
      button.textContent = descriptor.title;
      button.dataset.moduleId = descriptor.id;
      // Hidden until the server says it has a use for it.
      if (descriptor.available) button.hidden = true;
      button.addEventListener("click", () => this.activateTab(descriptor.id));
      this.tabsEl.appendChild(button);
    }
  }

  private activateTab(id: string, detail?: unknown): void {
    if (!this.ctx) return;
    const descriptor = listModules().find((m) => m.id === id);
    if (!descriptor) return;

    if (this.activeId !== id) {
      const previous = this.activeId ? this.mounted.get(this.activeId) : undefined;
      if (previous) {
        previous.deactivate();
        previous.hidden = true;
      }

      let element = this.mounted.get(id);
      if (!element) {
        element = descriptor.factory();
        element.init(this.ctx);
        this.contentEl.appendChild(element);
        this.mounted.set(id, element);
      }
      element.hidden = false;
      element.activate();

      this.activeId = id;
      this.highlightTab(id);
    }

    // Delivered whether or not this tab was already active: re-requesting
    // activation with a new `detail` (e.g. a different USB port's terminal
    // icon) must still reach the module even if its tab was already open.
    if (detail !== undefined) {
      this.mounted.get(id)?.onActivationDetail(detail);
    }
  }

  private highlightTab(id: string): void {
    const buttons = this.tabsEl.querySelectorAll<HTMLButtonElement>("button");
    for (const button of buttons) {
      const active = button.dataset.moduleId === id;
      button.className = `${TAB_BASE} ${tabColors(active)}`;
      if (active) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    }
  }

  /** The light/dark switch (SPEC §11.1): system (default) / light / dark, persisted per browser. */
  private renderThemeSwitch(ctx: ModuleContext): void {
    this.themeSwitchEl.replaceChildren();
    const options: Array<{ choice: ThemeChoice; label: string }> = [
      { choice: "system", label: "System" },
      { choice: "light", label: "Light" },
      { choice: "dark", label: "Dark" },
    ];
    for (const { choice, label } of options) {
      const button = document.createElement("button");
      button.type = "button";
      // The full word from `md` up, its first letter below; the title and
      // the accessible name always carry the whole word.
      const full = document.createElement("span");
      full.className = "hidden md:inline";
      full.textContent = label;
      const short = document.createElement("span");
      short.className = "md:hidden";
      short.setAttribute("aria-hidden", "true");
      short.textContent = label.charAt(0);
      button.append(full, short);
      button.title = `${label} theme`;
      button.setAttribute("aria-label", `${label} theme`);
      const active = choice === ctx.theme.choice;
      setSegment(button, active, "small");
      button.addEventListener("click", () => {
        ctx.theme.setChoice(choice);
        this.renderThemeSwitch(ctx);
      });
      this.themeSwitchEl.appendChild(button);
    }
  }

  private renderStatus(connection: ConnectionState): void {
    this.statusLabelEl.textContent = STATUS_LABEL[connection];
    this.statusEl.title = STATUS_LABEL[connection];
    this.statusEl.dataset.state = connection;
    this.statusDotEl.className = `h-2.5 w-2.5 rounded-full ${STATUS_DOT_CLASS[connection]}`;
  }

  private renderErrors(errors: readonly ErrorEntry[]): void {
    // Every store update comes through here; the banners change with the list only.
    if (errors === this.renderedErrors) return;
    this.renderedErrors = errors;
    this.errorsEl.replaceChildren();
    const hidden = errors.length - MAX_BANNERS;
    if (hidden > 0) {
      const more = document.createElement("p");
      more.className = "m-0 px-2.5 text-xs text-awic-fg-muted";
      more.textContent = `${hidden} earlier error${hidden === 1 ? "" : "s"}, shown as you dismiss these`;
      this.errorsEl.appendChild(more);
    }
    for (const err of errors.slice(-MAX_BANNERS)) {
      const row = document.createElement("div");
      row.className = "flex items-center justify-between gap-3 rounded-md bg-awic-danger-bg px-2.5 py-1.5 text-sm text-awic-danger";

      const text = document.createElement("span");
      text.textContent = `[${err.code}] ${err.msg}${err.count > 1 ? ` ×${err.count}` : ""}`;

      const dismiss = document.createElement("button");
      dismiss.type = "button";
      dismiss.className = "shrink-0 text-base leading-none text-current hover:opacity-70";
      dismiss.textContent = "×";
      dismiss.setAttribute("aria-label", "Dismiss");
      dismiss.addEventListener("click", () => {
        this.ctx?.store.update((state) => dismissError(state, err.seq));
      });

      row.append(text, dismiss);
      this.errorsEl.appendChild(row);
    }
  }
}

customElements.define("awic-app", AppShell);
