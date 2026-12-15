// "./pdfjs" must be the first import: it sets globalThis.pdfjsLib, which
// pdf_viewer.mjs reads when it is evaluated.
import { getDocument, PasswordResponses, PDFWorker, type PDFDocumentLoadingTask, type PDFDocumentProxy, type PageViewport } from "./pdfjs";
import { FindState } from "pdfjs-dist/web/pdf_viewer.mjs";
import { DocView, type ViewLocation, type ViewTarget } from "./docView";
import { selectionByPage, pdfPoint, type AnnotatePageView, type PageSelection } from "./annotate";
import { CommentsView, loadComments, type CommentDraft, type CommentEditRequest, type MarkupSubtype, type PdfComment } from "./comments";
import { NavigationHistory } from "./history";
import { OutlineView, resolveOutlinePositions, type OutlineNode, type PdfOutlineItem } from "./outline";
import { Sidebar, sidebarElements, type Side, type SidebarPanel, type SidebarState } from "./sidebar";

// ------------------------------------------------------------------ setup

interface Config {
  workerUrl: string;
  cMapUrl: string;
  standardFontDataUrl: string;
  wasmUrl: string;
  imageResourcesPath: string;
  defaultZoom: string;
  commentsLocation: Side;
}

/** Stored with vscode.setState(). VS Code returns it when it re-creates the webview. */
interface SavedState {
  location?: ViewLocation | null;
  scale?: string;
  sidebars?: Partial<Record<Side, SidebarState>>;
  toc?: Record<string, boolean>;
  tocScrollTop?: number;
  /** Up to version 0.2.0: the state of the only sidebar, on the left. */
  sidebarVisible?: boolean;
  sidebarWidth?: number;
}

/** What the extension tells about the comments of a document it sends. */
interface CommentInfo {
  /** Changes when the file under the edits changes: IDs of annotations are valid for one base. */
  base: number;
  /** The uid of the edit of each new annotation that is not saved, by annotation ID. */
  uids: Record<string, string>;
  /** Why the user cannot change the comments, or null. */
  readOnly: string | null;
}

type HostMessage =
  | { type: "load"; id: number; data: Uint8Array; reload: boolean; comments?: CommentInfo }
  | { type: "password"; id: number; password: string | null }
  | { type: "fileDeleted" }
  | { type: "error"; message: string }
  | { type: "toggleSidebar" }
  | { type: "toggleComments" }
  | { type: "commentsLocation"; side: Side }
  | { type: "navigate"; direction: "back" | "forward" }
  | { type: "showFragment"; fragment: string }
  | { type: "print" }
  | { type: "checkFocus" }
  | { type: "commentAuthor"; author: string }
  | { type: "editResult"; requestId: number; applied: boolean; uid: string | null };

declare function acquireVsCodeApi(): {
  postMessage(message: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
};

const vscode = acquireVsCodeApi();
const config = JSON.parse(document.getElementById("pr-config")!.textContent!) as Config;
const saved = (vscode.getState() ?? {}) as SavedState;

const PRESET_SCALES = new Set(["auto", "page-width", "page-fit"]);

const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const ui = {
  back: byId<HTMLButtonElement>("pr-back"),
  forward: byId<HTMLButtonElement>("pr-forward"),
  prev: byId<HTMLButtonElement>("pr-prev"),
  next: byId<HTMLButtonElement>("pr-next"),
  page: byId<HTMLInputElement>("pr-page"),
  pageCount: byId<HTMLSpanElement>("pr-page-count"),
  zoomOut: byId<HTMLButtonElement>("pr-zoom-out"),
  zoomIn: byId<HTMLButtonElement>("pr-zoom-in"),
  print: byId<HTMLButtonElement>("pr-print"),
  addNote: byId<HTMLButtonElement>("pr-add-note"),
  markupBar: byId<HTMLDivElement>("pr-markup-bar"),
  scale: byId<HTMLSelectElement>("pr-scale"),
  scaleCustom: byId<HTMLOptionElement>("pr-scale-custom"),
  find: byId<HTMLInputElement>("pr-find"),
  findResult: byId<HTMLSpanElement>("pr-find-result"),
  findPrev: byId<HTMLButtonElement>("pr-find-prev"),
  findNext: byId<HTMLButtonElement>("pr-find-next"),
  outline: byId<HTMLDivElement>("pr-outline"),
  outlineActions: byId<HTMLDivElement>("pr-outline-actions"),
  collapseAll: byId<HTMLButtonElement>("pr-collapse-all"),
  expandAll: byId<HTMLButtonElement>("pr-expand-all"),
  comments: byId<HTMLDivElement>("pr-comments"),
  commentsActions: byId<HTMLDivElement>("pr-comments-actions"),
  commentsToRight: byId<HTMLButtonElement>("pr-comments-to-right"),
  commentsToLeft: byId<HTMLButtonElement>("pr-comments-to-left"),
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
  const info = message.comments ?? NO_COMMENT_INFO;
  commentInfos.set(view, info);
  // A document that a reload replaces can fail to give its annotations.
  const comments = loadComments(pdfDocument, info.uids).catch((): PdfComment[] => []);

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
    const [resolved, loadedComments] = await Promise.all([withTimeout(positions, 500), withTimeout(comments, 500)]);
    if (generation !== loadGeneration) {
      return;
    }
    swapIn(view, outline, resolved ?? null, loadedComments ?? null);
    if (!resolved) {
      void positions.then((p) => outlineView.setPositions(outline, p)).then(() => updateCurrentOutlineItem());
    }
    if (!loadedComments) {
      void comments.then((c) => showComments(view, c));
    }
  } else {
    swapIn(view, outline, null, null);
    void positions.then((p) => outlineView.setPositions(outline, p)).then(() => updateCurrentOutlineItem());
    void comments.then((c) => {
      showComments(view, c);
      // The first load can have hidden the sidebar because it had nothing to show yet.
      if (view === active) {
        sidebarOf(commentsPanel).revealIfContent();
        fitSidebarWidths();
      }
    });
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

/** Shows `view` in place of the active view and updates toolbar, TOC and comments. */
function swapIn(
  view: DocView,
  outline: PdfOutlineItem[] | null,
  positions: Awaited<ReturnType<typeof resolveOutlinePositions>> | null,
  comments: PdfComment[] | null,
): void {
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
  // The marker of a new note was on a page of the old view.
  showNoteMarker();
  updateEditing();
  if (hadFocus || document.activeElement === document.body || document.activeElement === null) {
    view.container.focus({ preventScroll: true });
  }

  updateToolbar();
  resetFind();

  // Build the new tree and restore the scroll position in the same task, so
  // the sidebar is never painted in an intermediate state.
  const scrollTop = old ? ui.outline.scrollTop : tocScrollTop;
  outlineView.setOutline(outline, positions);
  if (sidebarOf(contentsPanel).isPanelShown(contentsPanel)) {
    ui.outline.scrollTop = scrollTop;
  }
  if (comments) {
    showComments(view, comments);
  }
  if (!old) {
    // No TOC: a sidebar that the user never showed or hid gives its space to the pages.
    for (const sidebar of Object.values(sidebars)) {
      sidebar.hideIfEmpty();
    }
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
  view.container.addEventListener("click", (event) => {
    if (view === active) {
      selectCommentOnPage(event.target);
    }
  });
  bus.on("pagerendered", () => {
    if (view === active) {
      showNoteMarker();
    }
  });
  // The bar for marked text: after the selection is made, not while the mouse makes it.
  view.container.addEventListener("pointerup", () => requestAnimationFrame(() => updateMarkupBar()));
  view.container.addEventListener("keyup", (event) => {
    if (event.shiftKey || event.key === "Shift") {
      updateMarkupBar();
    }
  });
  view.container.addEventListener(
    "scroll",
    () => {
      if (!ui.markupBar.hidden) {
        updateMarkupBar();
      }
    },
    { passive: true },
  );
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
 * Parameter "pagemode" of a fragment. The viewer has no thumbnails,
 * attachments or layers, so the values "thumbs", "attachments" and "layers"
 * have no effect. "none" hides the sidebar of the TOC.
 */
function setPageMode(mode: string): void {
  if (mode === "bookmarks" || mode === "outline") {
    sidebarOf(contentsPanel).showPanel(contentsPanel);
  } else if (mode === "none") {
    sidebarOf(contentsPanel).setVisible(false);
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

// ------------------------------------------------------------------ comments

/**
 * Space above a comment after a jump to it, and at its sides if the view
 * scrolls sideways to show it. In PDF units (1/72 inch).
 */
const COMMENT_MARGIN = 36;

const commentsView = new CommentsView(ui.comments, {
  navigate: (comment) => navigateToComment(comment),
  edit: (request, save) => sendEdit(request, save),
  changed: () => {
    const sidebar = sidebarOf(commentsPanel);
    sidebar.refresh();
    if (commentsView.hasDraft) {
      sidebar.showPanel(commentsPanel);
      fitSidebarWidths();
    }
  },
});

/** Shows the comments of `view`, if it is still the document on screen. */
function showComments(view: DocView, comments: PdfComment[]): void {
  if (view !== active) {
    return;
  }
  listedBase = (commentInfos.get(view) ?? NO_COMMENT_INFO).base;
  commentsView.setComments(comments, listedBase);
  hideReplyIcons(comments);
  // The panel is available only while the document has comments, or a new one.
  sidebarOf(commentsPanel).refresh();
}

/**
 * Many programs put a reply on the icon of its comment. The icons would
 * cover the icon of the comment, so the page shows only the comment: the
 * list shows the replies.
 */
const replyIconStyle = document.createElement("style");
document.head.append(replyIconStyle);
function hideReplyIcons(comments: PdfComment[]): void {
  const selectors = comments.flatMap((c) =>
    c.replies.filter((r) => r.subtype === "Text").map((r) => `.annotationLayer [data-annotation-id="${CSS.escape(r.id)}"]`),
  );
  replyIconStyle.textContent = selectors.length > 0 ? `${selectors.join(",\n")} { display: none; }` : "";
}

// ------------------------------------------------------------------ comment editing

/** For a document without the information, for example in the tests of other functions. */
const NO_COMMENT_INFO: CommentInfo = { base: 0, uids: {}, readOnly: "The extension did not send the comments." };
const commentInfos = new WeakMap<DocView, CommentInfo>();
/** The comment information of the document on screen. */
let commentInfo: CommentInfo = NO_COMMENT_INFO;
/**
 * The base of the document whose comments the list shows. After a reload,
 * the list can show the comments of the document before until the new ones
 * are read: their IDs are for that base.
 */
let listedBase = NO_COMMENT_INFO.base;

let editRequestCount = 0;
const editRequests = new Map<number, (uid: string | null) => void>();

function canEditComments(): boolean {
  return active !== null && commentInfo.readOnly === null;
}

/** The document on screen changed: its comments can be changed or not. */
function updateEditing(): void {
  commentInfo = (active && commentInfos.get(active)) ?? NO_COMMENT_INFO;
  const editable = canEditComments();
  ui.addNote.disabled = !editable;
  ui.addNote.title = editable || !active ? "Add Note" : `Add Note: ${commentInfo.readOnly}`;
  commentsView.setEditable(editable);
  if (!editable) {
    setPlacingNote(false);
    hideMarkupBar();
  }
}

/**
 * Sends an edit to the extension. Resolves with the uid of the edit, or null
 * if the extension did not make it, for example because the user cancelled
 * a question. The extension sends the changed document as a reload.
 */
function sendEdit(request: CommentEditRequest, save = false): Promise<string | null> {
  if (!canEditComments()) {
    return Promise.resolve(null);
  }
  const requestId = ++editRequestCount;
  return new Promise((resolve) => {
    editRequests.set(requestId, resolve);
    vscode.postMessage({ type: "editComment", requestId, base: listedBase, edit: request, save });
  });
}

function onEditResult(message: Extract<HostMessage, { type: "editResult" }>): void {
  const resolve = editRequests.get(message.requestId);
  editRequests.delete(message.requestId);
  resolve?.(message.applied ? message.uid : null);
}

const PLACE_NOTE_MESSAGE = "Click on the page where the note goes. Escape cancels.";
/** The next click on a page places a new note. */
let placingNote = false;

function setPlacingNote(on: boolean): void {
  if (on && !canEditComments()) {
    return;
  }
  placingNote = on;
  ui.viewerArea.classList.toggle("pr-placing-note", on);
  ui.addNote.setAttribute("aria-pressed", String(on));
  if (on) {
    showMessage(PLACE_NOTE_MESSAGE, "info");
  } else if (!ui.message.hidden && ui.message.textContent === PLACE_NOTE_MESSAGE) {
    hideMessage();
  }
}

ui.addNote.addEventListener("click", () => setPlacingNote(!placingNote));

// In the capture phase: the click places the note, and does not follow a link under it.
ui.viewerArea.addEventListener(
  "click",
  (event) => {
    const view = active;
    if (!placingNote || !view) {
      return;
    }
    const pageDiv = (event.target as Element | null)?.closest<HTMLElement>(".page");
    if (!pageDiv || !view.container.contains(pageDiv)) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const pageIndex = Number(pageDiv.dataset.pageNumber) - 1;
    const pageView = view.viewer.getPageView(pageIndex) as AnnotatePageView | undefined;
    if (!pageView) {
      return;
    }
    const [x, y] = pdfPoint(pageView, event.clientX, event.clientY);
    const opened = openDraft(
      {
        kind: "Note",
        pageIndex,
        markedText: "",
        textOptional: false,
        request: (text) => ({ kind: "note", pageIndex, x, y, text }),
        closed: () => removeNoteMarker(),
      },
      { pageIndex, x, y },
    );
    // If another text field stays open, the next click places the note.
    if (opened) {
      setPlacingNote(false);
    }
  },
  true,
);

/** Where the new note goes, on the page, while its text field is open. */
let noteMarker: { pageIndex: number; x: number; y: number; element: HTMLElement } | null = null;

/** Opens the text field of a new comment. Returns false if another text field with changed text stays open. */
function openDraft(draft: CommentDraft, marker?: { pageIndex: number; x: number; y: number }): boolean {
  // A text field with changed text, for example of another new note, stays open with its marker.
  if (!commentsView.openDraft(draft)) {
    return false;
  }
  removeNoteMarker();
  if (marker) {
    const element = document.createElement("div");
    element.className = "pr-note-marker";
    noteMarker = { ...marker, element };
    showNoteMarker();
  }
  return true;
}

/** Puts the marker of the new note on its page: again after pdf.js has drawn the page anew. */
function showNoteMarker(): void {
  const pageView = noteMarker && (active?.viewer.getPageView(noteMarker.pageIndex) as AnnotatePageView | undefined);
  if (!noteMarker || !pageView) {
    return;
  }
  const { viewport } = pageView;
  const [x, y] = viewport.convertToViewportPoint(noteMarker.x, noteMarker.y) as number[];
  // In percent of the page: the marker stays in place when the zoom changes.
  noteMarker.element.style.left = `${(100 * x) / viewport.width}%`;
  noteMarker.element.style.top = `${(100 * y) / viewport.height}%`;
  if (noteMarker.element.parentElement !== pageView.div) {
    pageView.div.append(noteMarker.element);
  }
}

function removeNoteMarker(): void {
  noteMarker?.element.remove();
  noteMarker = null;
}

/** The selected text that the bar for marked text acts on. */
let markupSelection: { view: DocView; parts: PageSelection[]; text: string } | null = null;

/** Shows the bar for marked text above the selected text of the pages, or hides it. */
function updateMarkupBar(): void {
  const view = active;
  const selection = document.getSelection();
  const range = selection && !selection.isCollapsed && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
  if (!view || !canEditComments() || placingNote || !range || !view.container.contains(range.commonAncestorContainer)) {
    hideMarkupBar();
    return;
  }
  const parts = selectionByPage(range, (pageIndex) => view.viewer.getPageView(pageIndex) as AnnotatePageView | undefined);
  if (parts.length === 0) {
    hideMarkupBar();
    return;
  }
  markupSelection = { view, parts, text: selection!.toString() };
  const bar = ui.markupBar;
  bar.hidden = false;
  const area = ui.viewerArea.getBoundingClientRect();
  const first = parts[0].clientRects[0];
  const last = parts.at(-1)!.clientRects.at(-1)!;
  const width = bar.offsetWidth;
  const height = bar.offsetHeight;
  // Above the first line, or below the last one if there is no space above.
  const above = first.top - height - 6;
  const top = above >= area.top + 4 ? above : Math.min(last.bottom + 6, area.bottom - height - 4);
  const left = Math.min(Math.max(first.left, area.left + 4), area.right - width - 4);
  bar.style.left = `${left}px`;
  bar.style.top = `${top}px`;
}

function hideMarkupBar(): void {
  ui.markupBar.hidden = true;
  markupSelection = null;
}

document.addEventListener("selectionchange", () => {
  if (!ui.markupBar.hidden && document.getSelection()?.isCollapsed !== false) {
    hideMarkupBar();
  }
});

// A click on the bar keeps the selection.
ui.markupBar.addEventListener("mousedown", (event) => event.preventDefault());
ui.markupBar.addEventListener("click", (event) => {
  const action = (event.target as Element | null)?.closest<HTMLButtonElement>("button[data-markup]")?.dataset.markup;
  const selection = markupSelection;
  if (!action || !selection || selection.view !== active) {
    return;
  }
  if (action === "Comment") {
    // A highlight with a comment: the text of the comment comes first. The
    // comment is on the first page of the selection, the other pages get a
    // highlight without one.
    const [part, ...more] = selection.parts;
    const opened = openDraft({
      kind: "Highlight",
      pageIndex: part.pageIndex,
      markedText: selection.text.replace(/\s+/g, " ").trim(),
      textOptional: true,
      request: (text) => ({ kind: "markup", subtype: "Highlight", pageIndex: part.pageIndex, quadPoints: part.quadPoints, text }),
      sent: () => void markText("Highlight", more),
      closed: () => undefined,
    });
    // If another text field stays open, the selection stays for the next try.
    if (opened) {
      hideMarkupBar();
      document.getSelection()?.removeAllRanges();
    }
  } else {
    hideMarkupBar();
    document.getSelection()?.removeAllRanges();
    void markText(action as MarkupSubtype, selection.parts);
  }
});

/** Marks the selected text, one annotation per page. */
async function markText(subtype: MarkupSubtype, parts: PageSelection[]): Promise<void> {
  for (const part of parts) {
    const uid = await sendEdit({ kind: "markup", subtype, pageIndex: part.pageIndex, quadPoints: part.quadPoints, text: "" });
    if (uid === null) {
      break;
    }
  }
}

/** The parts of a pdf.js PDFPageView that the comments use. */
interface CommentPageView {
  div: HTMLElement;
  viewport: PageViewport;
}

/** A rectangle on a page, in CSS pixels from the top left corner of the page as it is shown. */
interface PageBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** `rect` (PDF coordinates) as it is shown on the page, also on a rotated page. */
function pageBox(viewport: PageViewport, rect: readonly number[]): PageBox {
  const [x1, y1] = viewport.convertToViewportPoint(rect[0], rect[1]) as number[];
  const [x2, y2] = viewport.convertToViewportPoint(rect[2], rect[3]) as number[];
  return { left: Math.min(x1, x2), top: Math.min(y1, y2), right: Math.max(x1, x2), bottom: Math.max(y1, y2) };
}

function navigateToComment(comment: PdfComment): void {
  const view = active;
  const pageView = view?.viewer.getPageView(comment.pageIndex) as CommentPageView | undefined;
  if (!view || !pageView) {
    return;
  }
  userNavigated();
  const { viewport } = pageView;
  const box = pageBox(viewport, comment.rect);
  // One PDF unit is viewport.scale CSS pixels.
  const margin = COMMENT_MARGIN * viewport.scale;
  // The point above and to the left of the comment as it is shown, so that
  // the jump is right on a rotated page too.
  const [x, y] = viewport.convertToPdfPoint(box.left - margin, box.top - margin) as number[];
  const scrollLeft = view.container.scrollLeft;
  // Through the link service, so that Back returns to the old position.
  void view.linkService.goToDestination([comment.pageIndex, { name: "XYZ" }, x, y, null]).then(() => {
    if (view === active) {
      // pdf.js has also scrolled horizontally. Before the next frame, so the view does not jump sideways.
      view.container.scrollLeft = horizontalScrollForComment(view.container, pageView, box, margin, scrollLeft);
      flashComment(pageView, box);
    }
  });
}

/**
 * The horizontal scroll position after a jump to a comment. It stays as it
 * was if the comment is in view there. Otherwise the view scrolls as little as
 * shows the page, if the page fits in the width of the view, or else the
 * comment.
 */
function horizontalScrollForComment(
  container: HTMLElement,
  pageView: CommentPageView,
  box: PageBox,
  margin: number,
  scrollLeft: number,
): number {
  const width = container.clientWidth;
  const pageRect = pageView.div.getBoundingClientRect();
  // In the coordinates of the scrolled content.
  const pageLeft = pageRect.left - container.getBoundingClientRect().left - container.clientLeft + container.scrollLeft;
  const contentLeft = pageLeft + pageView.div.clientLeft;
  const inView = (start: number, end: number) => start >= scrollLeft - 1 && end <= scrollLeft + width + 1;
  /** The scroll position nearest to `scrollLeft` that shows start to end, with `space` at the sides. */
  const reveal = (start: number, end: number, space: number) =>
    end - start + 2 * space > width || start < scrollLeft ? start - space : end + space - width;

  if (inView(contentLeft + box.left, contentLeft + box.right)) {
    return scrollLeft;
  }
  if (pageRect.width <= width) {
    return reveal(pageLeft, pageLeft + pageRect.width, 0);
  }
  return reveal(contentLeft + box.left, contentLeft + box.right, margin);
}

/** Marks the annotation at `box` on its page for a moment. */
function flashComment(pageView: CommentPageView, box: PageBox): void {
  const { width, height } = pageView.viewport;
  const flash = document.createElement("div");
  flash.className = "pr-comment-flash";
  // In percent of the page: the mark stays on the annotation when the zoom changes.
  flash.style.left = `${(100 * box.left) / width}%`;
  flash.style.top = `${(100 * box.top) / height}%`;
  flash.style.width = `${(100 * (box.right - box.left)) / width}%`;
  flash.style.height = `${(100 * (box.bottom - box.top)) / height}%`;
  pageView.div.querySelector(".pr-comment-flash")?.remove();
  pageView.div.append(flash);
  flash.addEventListener("animationend", () => flash.remove());
}

/** A click on an annotation on the page selects its comment in the sidebar. */
function selectCommentOnPage(target: EventTarget | null): void {
  const element = target instanceof Element ? target.closest("[data-annotation-id]") : null;
  if (!element) {
    return;
  }
  // A popup names the annotations that it belongs to in aria-controls.
  const controls = element.getAttribute("aria-controls")?.split(",") ?? [];
  const ids = [element.getAttribute("data-annotation-id") ?? "", ...controls].map((id) => id.replace(/^(pdfjs_internal_id_|popup_)/, ""));
  commentsView.selectAnnotation(ids, sidebarOf(commentsPanel).isPanelShown(commentsPanel));
}

function toggleComments(): void {
  if (!sidebarOf(commentsPanel).togglePanel(commentsPanel)) {
    showMessage(active ? "This document has no comments." : "The document is not loaded yet.", "info", undefined, 3000);
  }
}

// ------------------------------------------------------------------ sidebars

const contentsPanel: SidebarPanel = {
  id: "contents",
  title: "Contents",
  name: "Table of Contents",
  element: ui.outline,
  actions: ui.outlineActions,
  isEmpty: () => outlineView.isEmpty,
  shown: () => {
    ui.outline.scrollTop = tocScrollTop;
  },
};

const commentsPanel: SidebarPanel = {
  id: "comments",
  title: "Comments",
  name: "Comments",
  element: ui.comments,
  actions: ui.commentsActions,
  isEmpty: () => commentsView.count === 0 && !commentsView.hasDraft,
  available: () => commentsView.count > 0 || commentsView.hasDraft,
  badge: () => String(commentsView.count),
  shown: () => commentsView.restoreScroll(),
};

const sidebars: Record<Side, Sidebar> = {
  left: createSidebar("left"),
  right: createSidebar("right"),
};
sidebars.left.add(contentsPanel);
sidebars[config.commentsLocation === "right" ? "right" : "left"].add(commentsPanel);
updateCommentsButtons();
// The window can be smaller than when the widths were saved.
fitSidebarWidths();

/** Applies the width limits again, for example after a sidebar came on screen. */
function fitSidebarWidths(): void {
  for (const sidebar of Object.values(sidebars)) {
    sidebar.setWidth(sidebar.width);
  }
}

function createSidebar(side: Side): Sidebar {
  const other: Side = side === "left" ? "right" : "left";
  // Up to version 0.2.0, the state had one sidebar, on the left.
  const legacy = side === "left" ? { visible: saved.sidebarVisible, width: saved.sidebarWidth } : undefined;
  return new Sidebar(side, sidebarElements(side), saved.sidebars?.[side] ?? legacy, {
    changed: () => persistSoon(),
    otherWidth: () => sidebars[other].occupiedWidth,
  });
}

function sidebarOf(panel: SidebarPanel): Sidebar {
  return sidebars.left.has(panel) ? sidebars.left : sidebars.right;
}

/** Moves the comments into the sidebar on `side`: the setting pdfLive.comments.location changed. */
function placeComments(side: Side): void {
  const from = sidebarOf(commentsPanel);
  const to = sidebars[side];
  if (from === to) {
    return;
  }
  const wasShown = from.isPanelShown(commentsPanel);
  const targetWasShown = to.isShown;
  from.remove(commentsPanel);
  to.add(commentsPanel);
  // As on the first load: a sidebar that the user has not shown or hidden hides if it has nothing to show.
  from.hideIfEmpty();
  if (wasShown) {
    // After "Move to Right Sidebar", the comments are still on screen.
    to.showPanel(commentsPanel);
  } else if (!targetWasShown && to.isShown) {
    // Comments that were not on screen do not take space from the pages now.
    to.setVisible(false);
  }
  updateCommentsButtons();
  fitSidebarWidths();
}

function updateCommentsButtons(): void {
  const side = sidebarOf(commentsPanel).side;
  ui.commentsToRight.hidden = side === "right";
  ui.commentsToLeft.hidden = side === "left";
}

// The extension changes the setting, and then sends "commentsLocation" to every viewer.
ui.commentsToRight.addEventListener("click", () => vscode.postMessage({ type: "moveComments", side: "right" }));
ui.commentsToLeft.addEventListener("click", () => vscode.postMessage({ type: "moveComments", side: "left" }));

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
  if (event.key === "Escape" && placingNote) {
    event.preventDefault();
    setPlacingNote(false);
    return;
  }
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

// Undo and Redo in a text field undo the typing. VS Code gets the keys of the
// webview, and for an editor with comment edits, its Undo would undo the
// last edit of the comments. The browser undoes the typing itself.
window.addEventListener(
  "keydown",
  (event) => {
    const key = event.key.toLowerCase();
    if ((event.ctrlKey || event.metaKey) && !event.altKey && (key === "z" || key === "y") && isEditable(event.target)) {
      event.stopPropagation();
    }
  },
  true,
);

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
 * lost. `hideAfterMs`: the message hides itself after this time.
 */
function showMessage(
  text: string,
  kind: "info" | "warning" | "error",
  action?: { label: string; run: () => void },
  hideAfterMs?: number,
): void {
  clearTimeout(messageTimer);
  if (hideAfterMs !== undefined) {
    messageTimer = setTimeout(hideMessage, hideAfterMs);
  }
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
      sidebars: { left: sidebars.left.getState(), right: sidebars.right.getState() },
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
      sidebarOf(contentsPanel).togglePanel(contentsPanel);
      break;
    case "toggleComments":
      toggleComments();
      break;
    case "commentsLocation":
      placeComments(message.side === "right" ? "right" : "left");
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
    case "commentAuthor":
      commentsView.setAuthor(typeof message.author === "string" ? message.author.trim() : "");
      break;
    case "editResult":
      onEditResult(message);
      break;
  }
});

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
