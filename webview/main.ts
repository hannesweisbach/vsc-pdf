// "./pdfjs" must be the first import: it sets globalThis.pdfjsLib, which
// pdf_viewer.mjs reads when it is evaluated.
import { getDocument, PasswordResponses, PDFWorker, type PDFDocumentLoadingTask, type PDFDocumentProxy } from "./pdfjs";
import { FindState } from "pdfjs-dist/web/pdf_viewer.mjs";
import { DocView, type ViewLocation, type ViewTarget } from "./docView";
import { NavigationHistory } from "./history";
import { OutlineView, resolveOutlinePositions, type OutlineNode, type PdfOutlineItem } from "./outline";

// ------------------------------------------------------------------ setup

interface Config {
  workerUrl: string;
  cMapUrl: string;
  standardFontDataUrl: string;
  wasmUrl: string;
  imageResourcesPath: string;
  defaultZoom: string;
}

/** Stored with vscode.setState(). VS Code returns it when it re-creates the webview. */
interface SavedState {
  location?: ViewLocation | null;
  scale?: string;
  sidebarVisible?: boolean;
  sidebarWidth?: number;
  toc?: Record<string, boolean>;
  tocScrollTop?: number;
}

type HostMessage =
  | { type: "load"; id: number; data: Uint8Array; reload: boolean }
  | { type: "password"; id: number; password: string | null }
  | { type: "fileDeleted" }
  | { type: "error"; message: string }
  | { type: "toggleSidebar" }
  | { type: "navigate"; direction: "back" | "forward" }
  | { type: "showFragment"; fragment: string }
  | { type: "print" }
  | { type: "checkFocus" };

declare function acquireVsCodeApi(): {
  postMessage(message: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
};

const vscode = acquireVsCodeApi();
const config = JSON.parse(document.getElementById("pr-config")!.textContent!) as Config;
const saved = (vscode.getState() ?? {}) as SavedState;

const DEFAULT_SIDEBAR_WIDTH = 280;
const PRESET_SCALES = new Set(["auto", "page-width", "page-fit"]);

const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const ui = {
  sidebarToggle: byId<HTMLButtonElement>("pr-sidebar-toggle"),
  back: byId<HTMLButtonElement>("pr-back"),
  forward: byId<HTMLButtonElement>("pr-forward"),
  prev: byId<HTMLButtonElement>("pr-prev"),
  next: byId<HTMLButtonElement>("pr-next"),
  page: byId<HTMLInputElement>("pr-page"),
  pageCount: byId<HTMLSpanElement>("pr-page-count"),
  zoomOut: byId<HTMLButtonElement>("pr-zoom-out"),
  zoomIn: byId<HTMLButtonElement>("pr-zoom-in"),
  print: byId<HTMLButtonElement>("pr-print"),
  scale: byId<HTMLSelectElement>("pr-scale"),
  scaleCustom: byId<HTMLOptionElement>("pr-scale-custom"),
  find: byId<HTMLInputElement>("pr-find"),
  findResult: byId<HTMLSpanElement>("pr-find-result"),
  findPrev: byId<HTMLButtonElement>("pr-find-prev"),
  findNext: byId<HTMLButtonElement>("pr-find-next"),
  outline: byId<HTMLDivElement>("pr-outline"),
  collapseAll: byId<HTMLButtonElement>("pr-collapse-all"),
  expandAll: byId<HTMLButtonElement>("pr-expand-all"),
  resizer: byId<HTMLDivElement>("pr-resizer"),
  viewerArea: byId<HTMLDivElement>("pr-viewer-area"),
  message: byId<HTMLDivElement>("pr-message"),
};

/**
 * One pdf.js worker for the lifetime of the webview. Documents are passed an
 * explicit PDFWorker, so destroying a document does not stop the worker.
 *
 * The worker script is loaded from a blob URL: a webview resource URL has a
 * different origin than the webview, and browsers do not start a worker from
 * a cross-origin URL.
 */
const workerPromise: Promise<PDFWorker> = (async () => {
  const response = await fetch(config.workerUrl);
  if (!response.ok) {
    throw new Error(`Cannot load the pdf.js worker (HTTP ${response.status}).`);
  }
  const source = await response.text();
  const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
  return PDFWorker.create({ port: new Worker(url, { type: "module" }) });
})();

// ------------------------------------------------------------------ state

/** The document on screen. */
let active: DocView | null = null;
/** A document that is loading or rendering behind `active`. */
let staging: { task: PDFDocumentLoadingTask; view: DocView | null } | null = null;
let loadGeneration = 0;
/** A load is in progress: from the "load" message to its end, also while the worker starts. */
let documentLoading = false;

/**
 * The position that the next reload restores. It is set when a reload starts
 * and cleared when the user scrolls, zooms or navigates. While it is set, all
 * reloads restore this position, not the position on screen. This matters
 * when an intermediate reload shows a shorter document (for example during a
 * LaTeX run): the view is clamped to the last page, and the next reload goes
 * back to the original position.
 */
let pinnedTarget: ViewTarget | null =
  saved.location || saved.scale ? { location: saved.location ?? null, scale: saved.scale ?? config.defaultZoom } : null;

/** A link fragment that arrived before a document was shown. See showFragment(). */
let pendingFragment: string | null = null;

let sidebarVisible = saved.sidebarVisible ?? true;
let sidebarWidth = saved.sidebarWidth ?? DEFAULT_SIDEBAR_WIDTH;
let tocScrollTop = saved.tocScrollTop ?? 0;
let documentPassword: string | undefined;
/** The password request that waits for an answer of the extension. */
let pendingPassword: { id: number; resolve: (password: string | null) => void } | null = null;
let passwordRequests = 0;

const outlineView = new OutlineView(
  ui.outline,
  {
    navigate: (node) => navigateToOutlineNode(node),
    stateChanged: () => {
      // Collapsing or expanding changes which row marks the current section.
      updateCurrentOutlineItem(false);
      persistSoon();
    },
  },
  saved.toc,
);

const navigation = new NavigationHistory({
  current: () => active?.location ?? null,
  goTo: (location) => {
    if (!active) {
      return;
    }
    userNavigated();
    active.restore({ location, scale: active.viewer.currentScaleValue });
    // "updateviewarea" reports the new position only after the next frame.
    // A second Back before that frame must see the new position.
    active.location = { ...location };
  },
  changed: () => updateHistoryButtons(),
});

function updateHistoryButtons(): void {
  ui.back.disabled = !navigation.canGoBack;
  ui.forward.disabled = !navigation.canGoForward;
  // The extension sets context keys, so that the Go Back and Go Forward keys
  // reach this view only when it has a navigation.
  vscode.postMessage({ type: "history", canGoBack: navigation.canGoBack, canGoForward: navigation.canGoForward });
}

function currentTarget(): ViewTarget {
  if (pinnedTarget) {
    return pinnedTarget;
  }
  if (active) {
    return { location: active.location, scale: active.viewer.currentScaleValue || config.defaultZoom };
  }
  return { location: null, scale: config.defaultZoom };
}

/** The user moved the view: the next reload keeps the position on screen. */
function userNavigated(): void {
  pinnedTarget = null;
}

// ------------------------------------------------------------------ loading

async function openDocument(message: Extract<HostMessage, { type: "load" }>): Promise<void> {
  const generation = ++loadGeneration;
  documentLoading = true;
  cancelStaging();
  const isReload = active !== null;
  if (isReload && !pinnedTarget) {
    pinnedTarget = currentTarget();
  }
  const loadingTimer = isReload ? undefined : setTimeout(() => showMessage("Loading…", "info"), 400);

  let task: PDFDocumentLoadingTask | undefined;
  let passwordCancelled = false;
  let pdfDocument: PDFDocumentProxy;
  let outline: PdfOutlineItem[] | null;
  try {
    const worker = await workerPromise;
    if (generation !== loadGeneration) {
      return;
    }
    const newTask = getDocument({
      data: message.data,
      worker,
      password: documentPassword,
      cMapUrl: config.cMapUrl,
      cMapPacked: true,
      standardFontDataUrl: config.standardFontDataUrl,
      wasmUrl: config.wasmUrl,
      // The webview fetches these files. The worker runs from a blob URL and
      // cannot read webview resources.
      useWorkerFetch: false,
    });
    task = newTask;
    newTask.onPassword = (update: (password: string) => void, reason: number) => {
      void requestPassword(reason === PasswordResponses.INCORRECT_PASSWORD).then((password) => {
        if (password === null) {
          passwordCancelled = true;
          void newTask.destroy();
        } else {
          documentPassword = password;
          update(password);
        }
      });
    };
    staging = { task: newTask, view: null };
    pdfDocument = await newTask.promise;
    outline = (await pdfDocument.getOutline().catch(() => null)) as PdfOutlineItem[] | null;
  } catch (error) {
    clearTimeout(loadingTimer);
    if (generation !== loadGeneration) {
      return;
    }
    staging = null;
    void task?.destroy();
    const text = passwordCancelled ? "The document is password protected." : errorText(error);
    // The password prompt can also close without an answer of the user, for
    // example when VS Code opens Quick Open or another prompt.
    // pdf.js has taken the bytes of the document: the extension sends the
    // file again, and pdf.js asks for the password again.
    const enterPassword = passwordCancelled
      ? { label: "Enter Password", run: () => vscode.postMessage({ type: "reload" }) }
      : undefined;
    showMessage(
      active ? `The changed file could not be loaded: ${text} The previous version is shown.` : `Cannot open the PDF: ${text}`,
      "error",
      enterPassword,
    );
    documentLoading = false;
    vscode.postMessage({ type: "loadFailed", id: message.id, message: text, passwordCancelled });
    return;
  }
  clearTimeout(loadingTimer);
  if (generation !== loadGeneration) {
    void task.destroy();
    return;
  }

  let initialTarget = currentTarget();
  const fragment = isReload ? null : pendingFragment;
  if (fragment !== null) {
    // The link target replaces the saved position.
    pendingFragment = null;
    userNavigated();
    initialTarget = { location: null, scale: initialTarget.scale };
  }
  const view = new DocView(ui.viewerArea, config.imageResourcesPath, task, pdfDocument, initialTarget, isReload, navigation, fragment);
  staging.view = view;
  attachViewListeners(view);
  const positions = resolveOutlinePositions(pdfDocument, outline);

  if (isReload) {
    // Render the new document behind the old one. Swap when the pages in view
    // are drawn, so the reload does not flash empty pages.
    await withTimeout(view.whenPagesInitialized(), 3000);
    await withTimeout(view.whenAllPagesLoaded(), 1500);
    if (generation !== loadGeneration) {
      return;
    }
    // All page sizes are known now. Apply the position again in case pages
    // before it have a different size than page 1.
    view.restore(currentTarget());
    await withTimeout(view.whenVisiblePagesRendered(), 2000);
    const resolved = await withTimeout(positions, 500);
    if (generation !== loadGeneration) {
      return;
    }
    swapIn(view, outline, resolved ?? null);
    if (!resolved) {
      void positions.then((p) => outlineView.setPositions(outline, p)).then(() => updateCurrentOutlineItem());
    }
  } else {
    swapIn(view, outline, null);
    void positions.then((p) => outlineView.setPositions(outline, p)).then(() => updateCurrentOutlineItem());
    // On the first load, pages after page 1 get their real size later. Wait
    // also for the jump to a link fragment, so that `currentTarget()` is the
    // location of its target.
    void Promise.all([view.whenAllPagesLoaded(), view.whenAtInitialPosition()]).then(() => {
      if (view === active && !view.userInteracted) {
        view.restore(currentTarget());
      }
    });
  }
  hideMessage();
  documentLoading = false;
  vscode.postMessage({ type: "loaded", id: message.id });
}

function cancelStaging(): void {
  if (!staging) {
    return;
  }
  if (staging.view) {
    staging.view.destroy();
  } else {
    void staging.task.destroy();
  }
  staging = null;
}

/** Shows `view` in place of the active view and updates toolbar and TOC. */
function swapIn(view: DocView, outline: PdfOutlineItem[] | null, positions: Awaited<ReturnType<typeof resolveOutlinePositions>> | null): void {
  const old = active;
  const hadFocus = old !== null && old.container.contains(document.activeElement);
  if (old) {
    // The user can have scrolled the old view while the new one rendered.
    view.restore(currentTarget());
  }
  view.container.classList.remove("pr-staging");
  active = view;
  staging = null;
  old?.destroy();
  if (hadFocus || document.activeElement === document.body || document.activeElement === null) {
    view.container.focus({ preventScroll: true });
  }

  updateToolbar();
  resetFind();

  // Build the new tree and restore the scroll position in the same task, so
  // the sidebar is never painted in an intermediate state.
  const scrollTop = old ? ui.outline.scrollTop : tocScrollTop;
  outlineView.setOutline(outline, positions);
  if (sidebarVisible) {
    ui.outline.scrollTop = scrollTop;
  }
  if (!old && saved.sidebarVisible === undefined && outlineView.isEmpty) {
    // No TOC and the user never toggled the sidebar: use the space for pages.
    setSidebarVisible(false, false);
  }
  updateCurrentOutlineItem();
}

function attachViewListeners(view: DocView): void {
  const bus = view.eventBus;
  bus.on("pagechanging", () => {
    if (view === active) {
      updatePageNumber();
    }
  });
  bus.on("scalechanging", (event: { scale: number; presetValue?: string }) => {
    if (view === active) {
      updateScaleSelect(event.scale, event.presetValue);
      persistSoon();
    }
  });
  bus.on("updateviewarea", () => {
    if (view === active) {
      updateCurrentOutlineItem();
      persistSoon();
    }
  });
  bus.on("updatefindmatchescount", (event: { matchesCount: MatchesCount }) => {
    if (view === active) {
      showFindResult(FindState.FOUND, event.matchesCount);
    }
  });
  bus.on("updatefindcontrolstate", (event: { state: number; matchesCount: MatchesCount }) => {
    if (view === active) {
      showFindResult(event.state, event.matchesCount);
    }
  });
  // PDFLinkService.setHash() sends these events for the parameters "search"
  // and "pagemode" of a fragment.
  bus.on("findfromurlhash", (event: { query: string | string[] | null }) => {
    if (view === active) {
      findFromFragment(event.query);
    }
  });
  bus.on("pagemode", (event: { mode: string }) => {
    if (view === active) {
      setPageMode(event.mode);
    }
  });
  for (const type of ["wheel", "keydown", "pointerdown", "touchstart"]) {
    view.container.addEventListener(
      type,
      () => {
        if (view === active) {
          userNavigated();
        }
      },
      { passive: true },
    );
  }
  view.container.addEventListener("wheel", (event) => onWheelZoom(view, event), { passive: false });
}

/**
 * Asks the extension for the password. A new request replaces the waiting
 * one: the answer to an old request (for example a prompt that a reload
 * replaced) does not answer the new one.
 */
function requestPassword(incorrect: boolean): Promise<string | null> {
  pendingPassword?.resolve(null);
  const id = ++passwordRequests;
  return new Promise((resolve) => {
    pendingPassword = { id, resolve };
    vscode.postMessage({ type: "passwordRequest", id, incorrect });
  });
}

// ------------------------------------------------------------------ link fragments

/**
 * Shows the target of a link to this file, for example "file.pdf#page=5".
 * The extension sends the fragment without the "#". If no document is shown
 * yet, the first load shows the target in place of the saved position.
 */
function showFragment(fragment: string): void {
  if (!active) {
    pendingFragment = fragment;
    return;
  }
  userNavigated();
  // Back returns to the position before the link, as for a link in the PDF.
  navigation.pushCurrentPosition();
  void active.showFragment(fragment);
}

/** Parameter "search" of a fragment: the words, or one phrase with "phrase=true". */
function findFromFragment(query: string | string[] | null): void {
  if (!query || query.length === 0) {
    return;
  }
  ui.find.value = typeof query === "string" ? query : query.join(" ");
  fragmentQuery = query;
  find(false, false);
}

/**
 * Parameter "pagemode" of a fragment. The sidebar shows only the TOC, so the
 * values "thumbs", "attachments" and "layers" have no effect.
 */
function setPageMode(mode: string): void {
  if (mode === "bookmarks" || mode === "outline") {
    setSidebarVisible(true);
  } else if (mode === "none") {
    setSidebarVisible(false);
  }
}

// ------------------------------------------------------------------ TOC

function navigateToOutlineNode(node: OutlineNode): void {
  if (!active) {
    return;
  }
  userNavigated();
  const { dest, url, action } = node.item;
  if (dest) {
    void active.linkService.goToDestination(dest);
  } else if (url) {
    vscode.postMessage({ type: "openExternal", url });
  } else if (action) {
    active.linkService.executeNamedAction(action);
  } else if (node.pageIndex !== null) {
    active.linkService.goToPage(node.pageIndex + 1);
  }
}

function updateCurrentOutlineItem(scroll = true): void {
  const location = active?.location;
  if (location) {
    outlineView.highlight(location.pageNumber - 1, location.top, scroll);
  }
}

ui.collapseAll.addEventListener("click", () => outlineView.collapseAll());
ui.expandAll.addEventListener("click", () => outlineView.expandAll());
ui.outline.addEventListener(
  "scroll",
  () => {
    tocScrollTop = ui.outline.scrollTop;
    persistSoon();
  },
  { passive: true },
);

// ------------------------------------------------------------------ sidebar

function setSidebarVisible(visible: boolean, persist = true): void {
  sidebarVisible = visible;
  document.body.classList.toggle("pr-sidebar-hidden", !visible);
  ui.sidebarToggle.setAttribute("aria-pressed", String(visible));
  if (visible) {
    // An element with display: none loses its scroll position.
    ui.outline.scrollTop = tocScrollTop;
  }
  if (persist) {
    saved.sidebarVisible = visible;
    persistSoon();
  }
}

function setSidebarWidth(width: number): void {
  const max = Math.max(160, Math.floor(window.innerWidth * 0.7));
  sidebarWidth = Math.min(max, Math.max(120, Math.round(width)));
  document.documentElement.style.setProperty("--pr-sidebar-width", `${sidebarWidth}px`);
}

ui.sidebarToggle.addEventListener("click", () => setSidebarVisible(!sidebarVisible));

ui.resizer.addEventListener("pointerdown", (event) => {
  event.preventDefault();
  ui.resizer.setPointerCapture(event.pointerId);
  ui.resizer.classList.add("pr-dragging");
  document.body.classList.add("pr-resizing");
  const left = ui.resizer.parentElement!.getBoundingClientRect().left;
  const onMove = (e: PointerEvent) => setSidebarWidth(e.clientX - left);
  const onEnd = () => {
    ui.resizer.removeEventListener("pointermove", onMove);
    ui.resizer.removeEventListener("pointerup", onEnd);
    ui.resizer.removeEventListener("pointercancel", onEnd);
    ui.resizer.classList.remove("pr-dragging");
    document.body.classList.remove("pr-resizing");
    persistSoon();
  };
  ui.resizer.addEventListener("pointermove", onMove);
  ui.resizer.addEventListener("pointerup", onEnd);
  ui.resizer.addEventListener("pointercancel", onEnd);
});
ui.resizer.addEventListener("dblclick", () => {
  setSidebarWidth(DEFAULT_SIDEBAR_WIDTH);
  persistSoon();
});

// Zoom presets such as "page-width" depend on the size of the view.
let resizeFrame = 0;
new ResizeObserver(() => {
  if (resizeFrame) {
    return;
  }
  resizeFrame = requestAnimationFrame(() => {
    resizeFrame = 0;
    for (const view of [active, staging?.view]) {
      if (!view) {
        continue;
      }
      const value = view.viewer.currentScaleValue;
      if (PRESET_SCALES.has(value)) {
        view.viewer.currentScaleValue = value;
      }
      view.viewer.update();
    }
  });
}).observe(ui.viewerArea);

// ------------------------------------------------------------------ toolbar

function updateToolbar(): void {
  ui.pageCount.textContent = active ? `/ ${active.numPages}` : "";
  ui.print.disabled = !active;
  updatePageNumber();
  if (active) {
    updateScaleSelect(active.viewer.currentScale, active.viewer.currentScaleValue);
  }
}

function updatePageNumber(): void {
  if (!active) {
    ui.page.value = "";
    return;
  }
  const page = active.viewer.currentPageNumber;
  if (document.activeElement !== ui.page) {
    ui.page.value = String(page);
  }
  ui.prev.disabled = page <= 1;
  ui.next.disabled = page >= active.numPages;
}

function updateScaleSelect(scale: number, presetValue: string | undefined): void {
  const options = Array.from(ui.scale.options);
  const preset = presetValue && options.find((o) => o.value === presetValue && o !== ui.scaleCustom);
  const numeric = options.find((o) => o !== ui.scaleCustom && Math.abs(Number(o.value) - scale) < 0.001);
  const match = preset || numeric;
  if (match) {
    ui.scale.value = match.value;
  } else if (scale > 0) {
    ui.scaleCustom.textContent = `${Math.round(scale * 100)}%`;
    ui.scale.value = ui.scaleCustom.value;
  }
}

ui.back.addEventListener("click", () => navigation.back());
ui.forward.addEventListener("click", () => navigation.forward());

// Mouse buttons 4 and 5 (Back, Forward). VS Code does not forward mouse
// buttons from a webview, so the webview handles them.
window.addEventListener("mouseup", (event) => {
  if (event.button === 3 || event.button === 4) {
    event.preventDefault();
    if (event.button === 3) {
      navigation.back();
    } else {
      navigation.forward();
    }
  }
});
window.addEventListener("mousedown", (event) => {
  if (event.button === 3 || event.button === 4) {
    event.preventDefault();
  }
});

ui.prev.addEventListener("click", () => {
  userNavigated();
  active?.viewer.previousPage();
});
ui.next.addEventListener("click", () => {
  userNavigated();
  active?.viewer.nextPage();
});
ui.page.addEventListener("focus", () => ui.page.select());
ui.page.addEventListener("change", () => {
  if (!active) {
    return;
  }
  const page = Number.parseInt(ui.page.value, 10);
  if (Number.isInteger(page)) {
    userNavigated();
    // Through the link service, so that Back returns to the old position.
    active.linkService.goToPage(Math.min(active.numPages, Math.max(1, page)));
  }
  ui.page.value = String(active.viewer.currentPageNumber);
});
ui.page.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    ui.page.dispatchEvent(new Event("change"));
    active?.container.focus({ preventScroll: true });
  } else if (event.key === "Escape") {
    updatePageNumber();
    active?.container.focus({ preventScroll: true });
  }
});
ui.zoomOut.addEventListener("click", () => {
  userNavigated();
  active?.viewer.decreaseScale();
});
ui.zoomIn.addEventListener("click", () => {
  userNavigated();
  active?.viewer.increaseScale();
});
ui.scale.addEventListener("change", () => {
  if (active && ui.scale.value !== ui.scaleCustom.value) {
    userNavigated();
    active.viewer.currentScaleValue = ui.scale.value;
  }
});

// ------------------------------------------------------------------ print

/**
 * Time after a print request in which another request is ignored. The time
 * counts from the last request, also an ignored one: a held key repeats the
 * request every few milliseconds, longer than any fixed time.
 */
const PRINT_REPEAT_MS = 1000;
/** A print request is in progress. */
let printBusy = false;
/** performance.now() of the last print request, also of an ignored one. */
let lastPrintRequest = -Infinity;

/**
 * Sends the document on screen to the extension, which opens a print page in
 * the browser. A webview cannot open the print dialog itself: its frame does
 * not have the sandbox flag "allow-modals", so window.print() does nothing.
 */
async function requestPrint(): Promise<void> {
  if (!active) {
    const text = documentLoading ? "The document is not loaded yet. Print it when it appears." : "There is no document to print.";
    showMessage(text, "warning");
    return;
  }
  // A double click or a held key opens one print page, not several.
  const now = performance.now();
  const repeated = now - lastPrintRequest < PRINT_REPEAT_MS;
  lastPrintRequest = now;
  if (printBusy || repeated) {
    return;
  }
  printBusy = true;
  try {
    let view = active;
    let data = await documentToPrint(view);
    // A reload replaced the document while it was read: print the new one.
    while (!data && active && active !== view) {
      view = active;
      data = await documentToPrint(view);
    }
    if (data) {
      vscode.postMessage({ type: "print", data });
    }
  } finally {
    printBusy = false;
  }
}

/**
 * The document of `view`, with the values of the form fields. null if a
 * reload replaced the view meanwhile, or if the document cannot be read: a
 * message then tells why.
 */
async function documentToPrint(view: DocView): Promise<Uint8Array | null> {
  const pdf = view.pdfDocument;
  const replaced = view.whenDestroyed.then(() => null);
  // With values in form fields: a copy of the document that contains the
  // values (an incremental update). The file itself does not change. The
  // viewer also stores values itself, for example for a preselected radio
  // button. Thus, if the copy fails, the file is printed.
  if (pdf.annotationStorage.size > 0) {
    try {
      return await Promise.race([pdf.saveDocument(), replaced]);
    } catch (error) {
      if (view !== active) {
        return null;
      }
      showMessage(`The values of the form fields are not printed: ${errorText(error)}`, "warning");
    }
  }
  try {
    return await Promise.race([pdf.getData(), replaced]);
  } catch (error) {
    if (view === active) {
      showMessage(`The document cannot be printed: ${errorText(error)}`, "error");
    }
    return null;
  }
}

ui.print.addEventListener("click", () => void requestPrint());

function onWheelZoom(view: DocView, event: WheelEvent): void {
  if (!(event.ctrlKey || event.metaKey) || view !== active) {
    return;
  }
  event.preventDefault();
  const rect = view.container.getBoundingClientRect();
  const origin = [event.clientX - rect.left, event.clientY - rect.top];
  const pixels = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? event.deltaY * 30 : event.deltaY;
  if (Math.abs(pixels) < 50) {
    // Touchpad pinch: many small events.
    view.viewer.updateScale({ scaleFactor: Math.exp(-pixels / 100), origin, drawingDelay: 400 });
  } else {
    view.viewer.updateScale({ steps: pixels < 0 ? 1 : -1, origin, drawingDelay: 400 });
  }
}

// ------------------------------------------------------------------ find

interface MatchesCount {
  current: number;
  total: number;
}

/**
 * The query of a "search" fragment. A list of words finds each word. Enter in
 * the find field repeats this query until the text in the field changes.
 */
let fragmentQuery: string | string[] | null = null;

function find(again: boolean, findPrevious: boolean): void {
  if (!active) {
    return;
  }
  const query = fragmentQuery ?? ui.find.value;
  if (!query) {
    active.eventBus.dispatch("findbarclose", { source: null });
    resetFind();
    return;
  }
  userNavigated();
  active.eventBus.dispatch("find", {
    source: null,
    type: again ? "again" : "",
    query,
    caseSensitive: false,
    entireWord: false,
    highlightAll: true,
    findPrevious,
    matchDiacritics: false,
  });
}

function showFindResult(state: number, count: MatchesCount | undefined): void {
  const notFound = state === FindState.NOT_FOUND;
  ui.find.classList.toggle("pr-not-found", notFound);
  if (notFound) {
    ui.findResult.textContent = "No results";
  } else if (count && count.total > 0) {
    ui.findResult.textContent = `${count.current} of ${count.total}`;
  } else if (state !== FindState.PENDING) {
    ui.findResult.textContent = "";
  }
}

function resetFind(): void {
  ui.find.classList.remove("pr-not-found");
  ui.findResult.textContent = "";
}

ui.find.addEventListener("input", () => {
  fragmentQuery = null;
  find(false, false);
});
ui.find.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    find(true, event.shiftKey);
  } else if (event.key === "Escape") {
    event.preventDefault();
    active?.eventBus.dispatch("findbarclose", { source: null });
    resetFind();
    active?.container.focus({ preventScroll: true });
  }
});
ui.findNext.addEventListener("click", () => find(true, false));
ui.findPrev.addEventListener("click", () => find(true, true));

// ------------------------------------------------------------------ keyboard

window.addEventListener("keydown", (event) => {
  const mod = event.ctrlKey || event.metaKey;
  if (mod && !event.altKey && event.key.toLowerCase() === "f") {
    event.preventDefault();
    ui.find.focus();
    ui.find.select();
    return;
  }
  if (event.key === "F3") {
    event.preventDefault();
    find(true, event.shiftKey);
    return;
  }
  // Single-key shortcuts only when the focus is on the pages, and not in a
  // form field of the document: there the keys type text or select options.
  if (
    !active ||
    mod ||
    event.altKey ||
    !active.container.contains(document.activeElement) ||
    isEditable(event.target)
  ) {
    return;
  }
  switch (event.key) {
    case "n":
    case "j":
      active.viewer.nextPage();
      break;
    case "p":
    case "k":
      active.viewer.previousPage();
      break;
    case "+":
    case "=":
      active.viewer.increaseScale();
      break;
    case "-":
      active.viewer.decreaseScale();
      break;
    default:
      return;
  }
  userNavigated();
  event.preventDefault();
});

/** Whether the keys typed into this element are its own: a form field or editable text. */
function isEditable(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.isContentEditable || target.matches("input, textarea, select"));
}

// ------------------------------------------------------------------ messages

let messageTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * Shows a message over the pages. A click on it hides it. `action` adds a
 * button: a click on the button runs it and hides the message. Such a
 * message stays at a click on its text, so that the button does not get
 * lost.
 */
function showMessage(text: string, kind: "info" | "warning" | "error", action?: { label: string; run: () => void }): void {
  clearTimeout(messageTimer);
  ui.message.replaceChildren(text);
  if (action) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "pr-message-action";
    button.textContent = action.label;
    button.addEventListener("click", action.run);
    ui.message.append(" ", button);
  }
  ui.message.classList.toggle("pr-has-action", action !== undefined);
  ui.message.classList.remove("pr-error", "pr-warning");
  if (kind !== "info") {
    ui.message.classList.add(`pr-${kind}`);
  }
  ui.message.hidden = false;
}

function hideMessage(): void {
  clearTimeout(messageTimer);
  ui.message.hidden = true;
}

ui.message.addEventListener("click", (event) => {
  if (!ui.message.classList.contains("pr-has-action") || event.target instanceof HTMLButtonElement) {
    hideMessage();
  }
});

function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  return Promise.race([promise, new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), ms))]);
}

// ------------------------------------------------------------------ persistence

let persistTimer: ReturnType<typeof setTimeout> | undefined;

function persistSoon(): void {
  persistTimer ??= setTimeout(() => {
    persistTimer = undefined;
    const target = currentTarget();
    const state: SavedState = {
      location: target.location,
      scale: target.scale,
      sidebarVisible: saved.sidebarVisible,
      sidebarWidth,
      toc: outlineView.getState(),
      tocScrollTop,
    };
    vscode.setState(state);
  }, 300);
}

// ------------------------------------------------------------------ start

window.addEventListener("message", (event: MessageEvent<HostMessage>) => {
  const message = event.data;
  switch (message.type) {
    case "load":
      void openDocument(message);
      break;
    case "password":
      if (message.id === pendingPassword?.id) {
        pendingPassword.resolve(message.password);
        pendingPassword = null;
      }
      break;
    case "fileDeleted":
      showMessage(active ? "The file was deleted. The last loaded version is shown." : "The file was deleted.", "warning");
      break;
    case "error":
      showMessage(message.message, "error");
      break;
    case "toggleSidebar":
      setSidebarVisible(!sidebarVisible);
      break;
    case "navigate":
      if (message.direction === "back") {
        navigation.back();
      } else {
        navigation.forward();
      }
      break;
    case "showFragment":
      showFragment(message.fragment);
      break;
    case "print":
      void requestPrint();
      break;
    case "checkFocus":
      postFocus(document.hasFocus());
      break;
  }
});

setSidebarWidth(sidebarWidth);
setSidebarVisible(sidebarVisible, false);
ui.back.disabled = true;
ui.forward.disabled = true;
workerPromise.catch((error: unknown) => showMessage(`Cannot start the PDF renderer: ${errorText(error)}`, "error"));
vscode.postMessage({ type: "ready" });

// The extension sets a context key, so that Ctrl+P prints only while the
// webview has the keyboard focus. Elsewhere, for example in the status bar
// or the tabs, Ctrl+P opens Quick Open.
function postFocus(focused: boolean): void {
  vscode.postMessage({ type: "focus", focused });
}
window.addEventListener("focus", () => postFocus(true));
window.addEventListener("blur", () => postFocus(false));
postFocus(document.hasFocus());
