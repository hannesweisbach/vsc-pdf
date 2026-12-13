/**
 * The sidebars on the left and on the right of the pages. A sidebar holds
 * panels, for example the table of contents. With one panel, the header shows
 * the title of the panel. With two or more, it shows a tab for each panel. A
 * sidebar without panels takes no space, and its toolbar button is hidden.
 */

export type Side = "left" | "right";

/** One view in a sidebar, for example the table of contents. */
export interface SidebarPanel {
  /** Identifies the panel in the saved state and in element IDs. */
  readonly id: string;
  /** Text in the header or on the tab, for example "Contents". */
  readonly title: string;
  /** Name for the toolbar button and for screen readers, for example "Table of Contents". */
  readonly name: string;
  /** The content. The sidebar shows it below its header. */
  readonly element: HTMLElement;
  /** Buttons for the header. The header shows them while the panel is the active one. */
  readonly actions?: HTMLElement;
  /** The panel has nothing to show for the document. */
  isEmpty(): boolean;
  /**
   * The panel came on screen. While a panel is hidden (display: none), the
   * scrollTop of its elements is 0. Chromium 151 restores the position when
   * the panel shows again; the panel can also set it here.
   */
  shown?(): void;
}

/** State of one sidebar, for vscode.setState(). */
export interface SidebarState {
  /** Set only when the user has shown or hidden the sidebar. */
  visible?: boolean;
  width?: number;
  /** ID of the active panel. */
  active?: string;
}

export interface SidebarCallbacks {
  /** The state for vscode.setState() changed. */
  changed(): void;
  /** The width that the sidebar on the other side takes now, in CSS pixels. */
  otherWidth(): number;
}

/** The elements of a sidebar in the webview HTML (src/webviewHtml.ts). */
export interface SidebarElements {
  sidebar: HTMLElement;
  header: HTMLElement;
  resizer: HTMLElement;
  /** Toolbar button that shows and hides the sidebar. */
  toggle: HTMLButtonElement;
  /** The toolbar button with its separator. Hidden while the sidebar has no panels. */
  toggleGroup: HTMLElement;
}

export function sidebarElements(side: Side): SidebarElements {
  const sidebar = document.getElementById(`pr-sidebar-${side}`)!;
  return {
    sidebar,
    header: sidebar.querySelector<HTMLElement>(".pr-sidebar-header")!,
    resizer: document.getElementById(`pr-resizer-${side}`)!,
    toggle: document.getElementById(`pr-sidebar-${side}-toggle`) as HTMLButtonElement,
    toggleGroup: document.getElementById(`pr-sidebar-${side}-controls`)!,
  };
}

export const DEFAULT_SIDEBAR_WIDTH = 280;
const MIN_SIDEBAR_WIDTH = 120;
/** The largest part of the window width that both sidebars together take. */
const MAX_SIDEBARS_SHARE = 0.7;
/** Also in a narrow window, the user can make a sidebar this wide. */
const MIN_MAX_SIDEBAR_WIDTH = 160;

interface Entry {
  readonly panel: SidebarPanel;
  /** Element around panel.element. Its role is "tabpanel" while the header shows tabs. */
  readonly container: HTMLElement;
  tab: HTMLButtonElement | null;
}

export class Sidebar {
  private readonly entries: Entry[] = [];
  private active: Entry | null = null;
  private visible: boolean;
  /** The visibility that the user chose. undefined while the user has not shown or hidden the sidebar. */
  private userVisible: boolean | undefined;
  private currentWidth: number;
  /** ID of the panel that was active when the state was saved. */
  private readonly savedActive: string | undefined;

  constructor(
    readonly side: Side,
    private readonly ui: SidebarElements,
    saved: SidebarState | undefined,
    private readonly callbacks: SidebarCallbacks,
  ) {
    this.userVisible = saved?.visible;
    this.visible = saved?.visible ?? true;
    this.currentWidth = saved?.width ?? DEFAULT_SIDEBAR_WIDTH;
    this.savedActive = saved?.active;
    ui.toggle.addEventListener("click", () => this.setVisible(!this.visible));
    ui.header.addEventListener("keydown", (event) => this.onHeaderKeyDown(event));
    this.listenToResizer();
    this.update();
  }

  get width(): number {
    return this.currentWidth;
  }

  /** The sidebar is on screen: it has a panel, and the user has not hidden it. */
  get isShown(): boolean {
    return this.visible && this.entries.length > 0;
  }

  /** The width that the sidebar takes from the pages. */
  get occupiedWidth(): number {
    return this.isShown ? this.currentWidth : 0;
  }

  has(panel: SidebarPanel): boolean {
    return this.entries.some((entry) => entry.panel === panel);
  }

  /** The panel is on screen: the sidebar is shown, and the panel is its active one. */
  isPanelShown(panel: SidebarPanel): boolean {
    return this.isShown && this.active?.panel === panel;
  }

  /**
   * Adds a panel after the other panels. It becomes the active panel if the
   * sidebar had none, or if it was the active one when the state was saved.
   */
  add(panel: SidebarPanel): void {
    const container = document.createElement("div");
    container.className = "pr-panel";
    container.id = `pr-panel-${panel.id}`;
    container.append(panel.element);
    this.ui.sidebar.append(container);
    const entry: Entry = { panel, container, tab: null };
    this.entries.push(entry);
    if (!this.active || panel.id === this.savedActive) {
      this.active = entry;
    }
    this.renderHeader();
    this.update();
  }

  /** `persist`: the user chose it, and the saved state records it. */
  setVisible(visible: boolean, persist = true): void {
    const wasShown = this.isShown;
    this.visible = visible;
    if (persist) {
      this.userVisible = visible;
    }
    this.update();
    if (this.isShown && !wasShown) {
      this.active?.panel.shown?.();
    }
    if (persist) {
      this.callbacks.changed();
    }
  }

  /** Shows the sidebar with `panel` as the active panel. */
  showPanel(panel: SidebarPanel): void {
    const entry = this.entries.find((e) => e.panel === panel);
    if (entry) {
      this.activate(entry);
      this.setVisible(true);
    }
  }

  /** Hides the sidebar if `panel` is on screen. Else shows the sidebar with `panel` as the active panel. */
  togglePanel(panel: SidebarPanel): void {
    if (this.isPanelShown(panel)) {
      this.setVisible(false);
    } else {
      this.showPanel(panel);
    }
  }

  /**
   * Hides the sidebar if none of its panels has content, so that the pages get
   * the space. Not if the user has shown or hidden the sidebar. The saved
   * state does not change.
   */
  hideIfEmpty(): void {
    if (this.userVisible === undefined && this.entries.length > 0 && this.entries.every((e) => e.panel.isEmpty())) {
      this.setVisible(false, false);
    }
  }

  getState(): SidebarState {
    return { visible: this.userVisible, width: this.currentWidth, active: this.active?.panel.id ?? this.savedActive };
  }

  /** Sets the width, within the limits. */
  setWidth(width: number): void {
    const max = Math.max(MIN_MAX_SIDEBAR_WIDTH, Math.floor(window.innerWidth * MAX_SIDEBARS_SHARE) - this.callbacks.otherWidth());
    this.currentWidth = Math.min(max, Math.max(MIN_SIDEBAR_WIDTH, Math.round(width)));
    this.applyWidth();
  }

  /** The CSS variable gives the space for the sidebar: 0 while it is hidden. */
  private applyWidth(): void {
    document.documentElement.style.setProperty(`--pr-${this.side}-width`, `${this.occupiedWidth}px`);
  }

  private activate(entry: Entry): void {
    if (entry === this.active) {
      return;
    }
    this.active = entry;
    this.update();
    if (this.isShown) {
      entry.panel.shown?.();
    }
    this.callbacks.changed();
  }

  /** Shows the active panel and hides the others, and shows or hides the sidebar. */
  private update(): void {
    const shown = this.isShown;
    this.ui.sidebar.hidden = !shown;
    this.ui.resizer.hidden = !shown;
    this.ui.toggleGroup.hidden = this.entries.length === 0;
    this.ui.toggle.setAttribute("aria-pressed", String(shown));
    for (const entry of this.entries) {
      const isActive = entry === this.active;
      entry.container.hidden = !isActive;
      if (entry.panel.actions) {
        entry.panel.actions.hidden = !isActive;
      }
      if (entry.tab) {
        entry.tab.setAttribute("aria-selected", String(isActive));
        // Roving tabindex: only the active tab is in the tab order.
        entry.tab.tabIndex = isActive ? 0 : -1;
      }
    }
    this.applyWidth();
  }

  /** The header: the title of the only panel, or a tab for each panel. Then the buttons of the panels. */
  private renderHeader(): void {
    const only = this.entries.length === 1 ? this.entries[0].panel : null;
    let title: HTMLElement;
    if (only) {
      title = document.createElement("span");
      title.className = "pr-sidebar-title";
      title.textContent = only.title;
    } else {
      title = document.createElement("div");
      title.className = "pr-sidebar-tabs";
      title.setAttribute("role", "tablist");
    }
    const actions = document.createElement("div");
    actions.className = "pr-sidebar-actions";
    for (const entry of this.entries) {
      entry.tab = only ? null : this.createTab(entry);
      if (entry.tab) {
        title.append(entry.tab);
        entry.container.setAttribute("role", "tabpanel");
        entry.container.setAttribute("aria-labelledby", entry.tab.id);
      } else {
        entry.container.removeAttribute("role");
        entry.container.removeAttribute("aria-labelledby");
      }
      if (entry.panel.actions) {
        actions.append(entry.panel.actions);
      }
    }
    this.ui.header.replaceChildren(title, actions);

    const sideName = this.side === "left" ? "Left" : "Right";
    this.ui.sidebar.setAttribute("aria-label", only ? only.name : `${sideName} sidebar`);
    this.ui.toggle.title = only ? `Toggle ${only.name}` : `Toggle ${sideName} Sidebar`;
  }

  private createTab(entry: Entry): HTMLButtonElement {
    const tab = document.createElement("button");
    tab.type = "button";
    tab.className = "pr-sidebar-tab";
    tab.id = `pr-tab-${entry.panel.id}`;
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-controls", entry.container.id);
    tab.textContent = entry.panel.title;
    tab.title = entry.panel.name;
    tab.addEventListener("click", () => this.activate(entry));
    return tab;
  }

  /** Left, Right, Home and End move between the tabs and activate them (the WAI-ARIA pattern for tabs). */
  private onHeaderKeyDown(event: KeyboardEvent): void {
    const index = this.entries.findIndex((entry) => entry.tab !== null && entry.tab === event.target);
    if (index < 0) {
      return;
    }
    const count = this.entries.length;
    let next: number;
    switch (event.key) {
      case "ArrowLeft":
        next = (index + count - 1) % count;
        break;
      case "ArrowRight":
        next = (index + 1) % count;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = count - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    const entry = this.entries[next];
    this.activate(entry);
    entry.tab!.focus();
  }

  private listenToResizer(): void {
    const resizer = this.ui.resizer;
    resizer.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      resizer.setPointerCapture(event.pointerId);
      resizer.classList.add("pr-dragging");
      document.body.classList.add("pr-resizing");
      // The sidebar starts at the left or right edge of the area that it shares with the pages.
      const area = resizer.parentElement!.getBoundingClientRect();
      const onMove = (e: PointerEvent) => this.setWidth(this.side === "left" ? e.clientX - area.left : area.right - e.clientX);
      const onEnd = () => {
        resizer.removeEventListener("pointermove", onMove);
        resizer.removeEventListener("pointerup", onEnd);
        resizer.removeEventListener("pointercancel", onEnd);
        resizer.classList.remove("pr-dragging");
        document.body.classList.remove("pr-resizing");
        this.callbacks.changed();
      };
      resizer.addEventListener("pointermove", onMove);
      resizer.addEventListener("pointerup", onEnd);
      resizer.addEventListener("pointercancel", onEnd);
    });
    resizer.addEventListener("dblclick", () => {
      this.setWidth(DEFAULT_SIDEBAR_WIDTH);
      this.callbacks.changed();
    });
  }
}
