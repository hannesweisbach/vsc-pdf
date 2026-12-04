import type { PDFDocumentProxy } from "pdfjs-dist";

/** One entry of the array that PDFDocumentProxy.getOutline() returns. */
export type PdfOutlineItem = Awaited<ReturnType<PDFDocumentProxy["getOutline"]>>[number] & {
  action?: string | null;
};

/** One TOC entry together with its DOM elements. */
export interface OutlineNode {
  /**
   * Identifies the entry across reloads: the titles of all ancestors and of
   * the entry itself, each with the number of earlier siblings that have the
   * same title. The key does not depend on page numbers, so an entry keeps its
   * expanded state when text is added before it.
   */
  readonly key: string;
  readonly item: PdfOutlineItem;
  readonly parent: OutlineNode | null;
  readonly children: OutlineNode[];
  readonly depth: number;
  /** 0-based page index of the destination, once resolved. */
  pageIndex: number | null;
  /** PDF y coordinate of the destination on its page (null = top of page). */
  y: number | null;
  element: HTMLElement;
  row: HTMLElement;
  pageLabel: HTMLElement;
}

export interface OutlineCallbacks {
  /** The user activated an entry (click, Enter). */
  navigate(node: OutlineNode): void;
  /** Expanded state changed. */
  stateChanged(): void;
}

/** Page index (0-based) and y coordinate of the destination of each entry. */
export type OutlinePositions = Map<PdfOutlineItem, { pageIndex: number; y: number | null }>;

/** Looks up the destination page and y position of every TOC entry. */
export async function resolveOutlinePositions(
  pdfDocument: PDFDocumentProxy,
  items: PdfOutlineItem[] | null,
): Promise<OutlinePositions> {
  const positions: OutlinePositions = new Map();
  const pageIndexByRef = new Map<string, Promise<number | null>>();
  const pageIndexOf = (ref: { num: number; gen: number }): Promise<number | null> => {
    const refKey = `${ref.num}R${ref.gen}`;
    let promise = pageIndexByRef.get(refKey);
    if (!promise) {
      promise = pdfDocument.getPageIndex(ref).catch(() => null);
      pageIndexByRef.set(refKey, promise);
    }
    return promise;
  };
  const resolve = async (item: PdfOutlineItem): Promise<void> => {
    try {
      const explicit = typeof item.dest === "string" ? await pdfDocument.getDestination(item.dest) : item.dest;
      if (!Array.isArray(explicit) || explicit.length < 2) {
        return;
      }
      const [ref, mode] = explicit as [unknown, { name?: string } | null];
      let pageIndex: number | null = null;
      if (ref && typeof ref === "object") {
        pageIndex = await pageIndexOf(ref as { num: number; gen: number });
      } else if (Number.isInteger(ref)) {
        pageIndex = ref as number;
      }
      if (pageIndex !== null) {
        positions.set(item, { pageIndex, y: destinationTop(mode?.name, explicit) });
      }
    } catch {
      // Broken destination: the entry gets no page number.
    }
  };
  const all: Promise<void>[] = [];
  const walk = (list: PdfOutlineItem[]) => {
    for (const item of list) {
      all.push(resolve(item));
      walk(item.items);
    }
  };
  walk(items ?? []);
  await Promise.all(all);
  return positions;
}

export class OutlineView {
  /** All nodes in document order. */
  private nodes: OutlineNode[] = [];
  private roots: OutlineNode[] = [];
  private byElement = new WeakMap<Element, OutlineNode>();
  /**
   * Expanded state by key. Keys of entries that are no longer in the document
   * stay in the map, so an entry that is removed and added again gets its old
   * state back.
   */
  private readonly expanded: Map<string, boolean>;
  private current: OutlineNode | null = null;
  /** Key of the current entry. Unlike `current`, it survives setOutline(). */
  private currentKey: string | null = null;
  private focused: OutlineNode | null = null;
  private items: PdfOutlineItem[] | null = null;

  constructor(
    private readonly container: HTMLElement,
    private readonly callbacks: OutlineCallbacks,
    savedState: Record<string, boolean> | undefined,
  ) {
    this.expanded = new Map(Object.entries(savedState ?? {}));
    container.addEventListener("click", (event) => this.onClick(event));
    container.addEventListener("dblclick", (event) => this.onDoubleClick(event));
    container.addEventListener("keydown", (event) => this.onKeyDown(event));
    container.addEventListener("focusin", (event) => {
      const node = this.nodeFromEvent(event);
      if (node) {
        this.setFocused(node, false);
      }
    });
  }

  get isEmpty(): boolean {
    return this.nodes.length === 0;
  }

  /** Expanded state by key, for vscode.setState(). */
  getState(): Record<string, boolean> {
    return Object.fromEntries(this.expanded);
  }

  /**
   * Replaces the tree. Entries whose key existed before keep their expanded
   * state. New entries use the open/closed flag stored in the PDF.
   */
  setOutline(items: PdfOutlineItem[] | null, positions: OutlinePositions | null): void {
    this.items = items;
    this.nodes = [];
    this.roots = [];
    this.byElement = new WeakMap();
    this.current = null;
    const hadFocus = this.container.contains(document.activeElement);
    const focusedKey = this.focused?.key;
    this.focused = null;

    const fragment = document.createDocumentFragment();
    if (!items || items.length === 0) {
      const empty = document.createElement("div");
      empty.className = "pr-toc-empty";
      empty.textContent = "This document has no table of contents.";
      fragment.append(empty);
    } else {
      this.roots = this.build(items, null, "", fragment, items.length === 1);
    }
    this.container.replaceChildren(fragment);

    if (positions) {
      this.setPositions(items, positions);
    }

    const focusTarget = this.nodes.find((n) => n.key === focusedKey) ?? this.visibleNodes()[0] ?? null;
    if (focusTarget) {
      this.setFocused(focusTarget, hadFocus);
    }
  }

  private build(
    items: PdfOutlineItem[],
    parent: OutlineNode | null,
    parentKey: string,
    target: Node,
    singleRoot: boolean,
  ): OutlineNode[] {
    const depth = parent ? parent.depth + 1 : 0;
    const seen = new Map<string, number>();
    const result: OutlineNode[] = [];
    for (const item of items) {
      const title = normalizeTitle(item.title);
      const index = seen.get(title) ?? 0;
      seen.set(title, index + 1);
      const key = `${parentKey}\u001f${title}\u001e${index}`;

      const element = document.createElement("div");
      element.className = "pr-toc-item";
      element.setAttribute("role", "treeitem");
      element.setAttribute("aria-level", String(depth + 1));
      element.tabIndex = -1;

      const row = document.createElement("div");
      row.className = "pr-toc-row";
      row.style.setProperty("--depth", String(depth));
      row.title = title;

      const twisty = document.createElement("span");
      twisty.className = "pr-twisty";
      const label = document.createElement("span");
      label.className = "pr-toc-label";
      label.textContent = title;
      if (item.bold) {
        label.classList.add("pr-bold");
      }
      if (item.italic) {
        label.classList.add("pr-italic");
      }
      const pageLabel = document.createElement("span");
      pageLabel.className = "pr-toc-page";
      row.append(twisty, label, pageLabel);
      element.append(row);

      const node: OutlineNode = { key, item, parent, children: [], depth, pageIndex: null, y: null, element, row, pageLabel };
      this.nodes.push(node);
      this.byElement.set(element, node);
      result.push(node);

      if (item.items.length > 0) {
        element.classList.add("pr-has-children");
        const group = document.createElement("div");
        group.className = "pr-toc-children";
        group.setAttribute("role", "group");
        group.style.setProperty("--depth", String(depth));
        node.children.push(...this.build(item.items, node, key, group, false));
        element.append(group);
        const isExpanded = this.expanded.get(key) ?? (singleRoot || (item.count ?? 0) > 0);
        this.applyExpanded(node, isExpanded);
      }
      target.appendChild(element);
    }
    return result;
  }

  /** Sets page labels and positions, if `items` is still the outline shown. */
  setPositions(items: PdfOutlineItem[] | null, positions: OutlinePositions): void {
    if (items !== this.items) {
      return;
    }
    for (const node of this.nodes) {
      const position = positions.get(node.item);
      node.pageIndex = position?.pageIndex ?? null;
      node.y = position?.y ?? null;
      node.pageLabel.textContent = node.pageIndex === null ? "" : String(node.pageIndex + 1);
    }
  }

  /**
   * Marks the last entry whose destination is above the given position as the
   * current section. If that entry is inside a collapsed parent, the nearest
   * visible ancestor is marked instead.
   */
  highlight(pageIndex: number, top: number, scroll = true): void {
    let found: OutlineNode | null = null;
    // Count a heading as reached when it is less than about 1/3 inch below
    // the top edge of the view.
    const slack = 24;
    for (const node of this.nodes) {
      if (node.pageIndex === null) {
        continue;
      }
      const reached = node.pageIndex < pageIndex || (node.pageIndex === pageIndex && (node.y === null || node.y >= top - slack));
      if (reached && (!found || node.pageIndex >= found.pageIndex!)) {
        found = node;
      }
    }
    let visible = found;
    for (let n = found?.parent ?? null; n; n = n.parent) {
      if (!this.isExpanded(n)) {
        visible = n;
      }
    }
    if (visible === this.current) {
      return;
    }
    // After setOutline() the same entry has a new node. Do not scroll the
    // sidebar for it: a reload must not move the TOC.
    const sameEntry = visible !== null && visible.key === this.currentKey;
    this.current?.row.classList.remove("pr-current");
    this.current = visible;
    this.currentKey = visible?.key ?? null;
    if (visible) {
      visible.row.classList.add("pr-current");
      if (scroll && !sameEntry && !this.container.matches(":hover")) {
        visible.row.scrollIntoView({ block: "nearest" });
      }
    }
  }

  expandAll(): void {
    for (const node of this.nodes) {
      if (node.children.length > 0) {
        this.setExpanded(node, true, false);
      }
    }
    this.callbacks.stateChanged();
  }

  collapseAll(): void {
    for (const node of this.nodes) {
      if (node.children.length > 0) {
        this.setExpanded(node, false, false);
      }
    }
    if (this.focused) {
      let root = this.focused;
      while (root.parent) {
        root = root.parent;
      }
      this.setFocused(root, this.container.contains(document.activeElement));
    }
    this.callbacks.stateChanged();
  }

  private isExpanded(node: OutlineNode): boolean {
    return node.children.length > 0 && !node.element.classList.contains("pr-collapsed");
  }

  private applyExpanded(node: OutlineNode, expanded: boolean): void {
    node.element.classList.toggle("pr-collapsed", !expanded);
    node.element.setAttribute("aria-expanded", String(expanded));
  }

  private setExpanded(node: OutlineNode, expanded: boolean, notify = true): void {
    if (node.children.length === 0) {
      return;
    }
    this.applyExpanded(node, expanded);
    this.expanded.set(node.key, expanded);
    if (notify) {
      this.callbacks.stateChanged();
    }
  }

  private toggle(node: OutlineNode): void {
    this.setExpanded(node, !this.isExpanded(node));
  }

  /** Nodes that are not inside a collapsed parent, in document order. */
  private visibleNodes(): OutlineNode[] {
    const result: OutlineNode[] = [];
    const walk = (nodes: OutlineNode[]) => {
      for (const node of nodes) {
        result.push(node);
        if (this.isExpanded(node)) {
          walk(node.children);
        }
      }
    };
    walk(this.roots);
    return result;
  }

  /** Roving tabindex: only the focused entry is in the tab order. */
  private setFocused(node: OutlineNode, moveFocus: boolean): void {
    if (this.focused && this.focused !== node) {
      this.focused.element.tabIndex = -1;
    }
    this.focused = node;
    node.element.tabIndex = 0;
    if (moveFocus) {
      node.element.focus({ preventScroll: true });
      node.row.scrollIntoView({ block: "nearest" });
    }
  }

  private nodeFromEvent(event: Event): OutlineNode | null {
    const element = (event.target as Element | null)?.closest(".pr-toc-item");
    return element ? (this.byElement.get(element) ?? null) : null;
  }

  private onClick(event: MouseEvent): void {
    const node = this.nodeFromEvent(event);
    if (!node) {
      return;
    }
    // A click inside the row only; clicks on the children group belong to a
    // child entry, which closest() already returned.
    this.setFocused(node, true);
    if ((event.target as Element).closest(".pr-twisty")) {
      this.toggle(node);
      return;
    }
    this.callbacks.navigate(node);
  }

  private onDoubleClick(event: MouseEvent): void {
    const node = this.nodeFromEvent(event);
    if (node && !(event.target as Element).closest(".pr-twisty")) {
      this.toggle(node);
    }
  }

  private onKeyDown(event: KeyboardEvent): void {
    const node = this.focused;
    if (!node) {
      return;
    }
    const visible = this.visibleNodes();
    const index = visible.indexOf(node);
    let handled = true;
    switch (event.key) {
      case "ArrowDown":
        if (index < visible.length - 1) {
          this.setFocused(visible[index + 1], true);
        }
        break;
      case "ArrowUp":
        if (index > 0) {
          this.setFocused(visible[index - 1], true);
        }
        break;
      case "ArrowRight":
        if (node.children.length > 0 && !this.isExpanded(node)) {
          this.setExpanded(node, true);
        } else if (node.children.length > 0) {
          this.setFocused(node.children[0], true);
        }
        break;
      case "ArrowLeft":
        if (this.isExpanded(node)) {
          this.setExpanded(node, false);
        } else if (node.parent) {
          this.setFocused(node.parent, true);
        }
        break;
      case "Home":
        if (visible.length > 0) {
          this.setFocused(visible[0], true);
        }
        break;
      case "End":
        if (visible.length > 0) {
          this.setFocused(visible[visible.length - 1], true);
        }
        break;
      case "Enter":
      case " ":
        this.callbacks.navigate(node);
        break;
      default:
        handled = false;
    }
    if (handled) {
      event.preventDefault();
      event.stopPropagation();
    }
  }
}

function normalizeTitle(title: string): string {
  // Some generators put line breaks or runs of spaces into titles.
  return title.replace(/\s+/g, " ").trim();
}

/** The y coordinate that a destination scrolls to, or null for the page top. */
function destinationTop(mode: string | undefined, dest: unknown[]): number | null {
  let value: unknown = null;
  switch (mode) {
    case "XYZ":
      value = dest[3];
      break;
    case "FitH":
    case "FitBH":
      value = dest[2];
      break;
    case "FitR":
      value = dest[5];
      break;
  }
  return typeof value === "number" ? value : null;
}
