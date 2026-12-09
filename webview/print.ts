// Print page. The extension opens it in the system browser (see
// src/printServer.ts), because a VS Code webview cannot open a print dialog.
// The page shows the document in a frame, in the PDF viewer of the browser.
// When the frame has loaded, the page opens the print dialog of the frame:
// the browser prints the PDF itself.

const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const ui = {
  status: byId<HTMLParagraphElement>("pr-status"),
  print: byId<HTMLButtonElement>("pr-print"),
  frame: byId<HTMLIFrameElement>("pr-document"),
};
const documentUrl = new URL("document.pdf", document.baseURI).href;
const statusUrl = new URL("status", document.baseURI).href;

/** Time after which the page tells that the browser may have downloaded the document. */
const NO_VIEWER_MS = 10_000;

/**
 * What the frame shows:
 * - loading: not the document yet. The frame stays empty if the browser
 *   downloads the document instead of showing it.
 * - document: the document, in the PDF viewer of the browser.
 * - otherViewer: the document, in a viewer of another origin whose print()
 *   fails, for example the viewer of a PDF extension in Chrome.
 * - serverError: a reply of the server that is not the document, for example
 *   for an expired print page.
 * - failed: an error page of the browser: it could not load the document,
 *   for example because the server has stopped.
 * - left: another page, for example after a link in the document.
 */
type FrameState = "loading" | "document" | "otherViewer" | "serverError" | "failed" | "left";

const STATUS: Record<Exclude<FrameState, "loading">, string> = {
  document: "If the print dialog does not open, click Print.",
  otherViewer: "The browser shows the document in a viewer that this page cannot print. Print it in the viewer.",
  serverError: "The server did not send the document. The frame below tells why.",
  failed: "The browser could not load the document. Print the document again in VS Code.",
  left: "The frame no longer shows the document. Reload the page to show it again, or print the document again in VS Code.",
};
const DOWNLOAD_HINT = "If the document does not appear, the browser may have downloaded it. Open the download to print it.";
const FAILED_HINT = "If the document does not appear, the browser could not load it. Print the document again in VS Code.";
const NOT_LOADED = "The document is not loaded yet. Print it when it appears.";

let state: FrameState = "loading";
/** The page has opened the print dialog by itself. It does that one time. */
let printed = false;
/**
 * The browser shows the document in a PDF viewer of another origin: Firefox.
 * The page cannot read the address of such a frame, but print() of the
 * frame works. A later frame of another origin is the viewer again, for
 * example after Back in the frame.
 */
let foreignViewer = false;
/**
 * The frame has shown the document at the address of the document: Chrome.
 * A later frame of another origin is another page, for example the error
 * page of Chrome for a link that the CSP of this page blocks.
 */
let sameOriginDocument = false;
/** What the page tells while the frame does not show the document. See checkViewer(). */
let loadingText = NOT_LOADED;
/** The frame has fired a load event since this script runs. */
let frameLoadSeen = false;
/** Counts the checks of the frame: the result of an older check is dropped. */
let checks = 0;

/**
 * Address of the document in the frame, without the fragment (#...), or
 * undefined if the page cannot read it. The PDF viewer of the browser can
 * change the fragment, for example for a link in the document.
 */
function frameUrl(): string | undefined {
  let href: string | undefined;
  try {
    href = ui.frame.contentWindow?.location.href;
  } catch {
    // The document of the frame has another origin.
    return undefined;
  }
  if (href === undefined) {
    return undefined;
  }
  const url = new URL(href);
  url.hash = "";
  return url.href;
}

function showStatus(text: string, error = false): void {
  ui.status.textContent = text;
  ui.status.classList.toggle("pr-error", error);
}

/** The window of the frame if it shows the document. */
function documentWindow(): Window | null {
  return state === "document" ? ui.frame.contentWindow : null;
}

/** Whether the server has sent the document. */
async function documentServed(): Promise<boolean> {
  try {
    const response = await fetch(statusUrl, { cache: "no-store" });
    return response.ok && (await response.json()).served === true;
  } catch {
    // For example, the server has stopped.
    return false;
  }
}

/** What the frame shows after a load. */
async function frameState(): Promise<FrameState> {
  const url = frameUrl();
  if (url !== undefined) {
    if (url === "about:blank") {
      // The empty frame: before the document, or after a download.
      return state === "loading" ? "loading" : "left";
    }
    if (url !== documentUrl) {
      return "left";
    }
    const doc = ui.frame.contentDocument;
    if (doc?.readyState !== "complete") {
      return state;
    }
    if (doc.contentType !== "application/pdf") {
      return "serverError";
    }
    sameOriginDocument = true;
    return "document";
  }
  // A frame of another origin.
  if (foreignViewer) {
    return "document";
  }
  if (sameOriginDocument) {
    return "left";
  }
  // The PDF viewer of Firefox, the viewer of a PDF extension, or an error
  // page of the browser. The viewers have the document from the server.
  if (await documentServed()) {
    foreignViewer = true;
    return "document";
  }
  return "failed";
}

/** Shows the state, and prints the document when it appears the first time. */
function setState(next: FrameState): void {
  state = next;
  if (next === "loading") {
    return;
  }
  clearTimeout(noViewer);
  if (next === "document" && !printed) {
    printed = true;
    ui.print.disabled = false;
    showStatus(STATUS.document);
    printDocument();
  } else {
    showStatus(STATUS[next], next === "serverError" || next === "failed");
  }
}

async function onFrameLoad(): Promise<void> {
  const check = ++checks;
  const next = await frameState();
  if (check === checks) {
    setState(next);
  }
}

/** Opens the print dialog of the PDF viewer in the frame. */
function printDocument(): void {
  const win = documentWindow();
  if (!win) {
    showStatus(unavailableText(), state === "serverError" || state === "failed");
    return;
  }
  try {
    win.print();
    // print() returns when the dialog closes. Ctrl+P must reach this page:
    // with the keyboard focus in the frame, Chrome and Firefox print this
    // page, not the document.
    focusPage();
  } catch (error) {
    if (foreignViewer) {
      // Not the PDF viewer of Firefox: other browsers do not allow print()
      // of a frame of another origin.
      foreignViewer = false;
      setState("otherViewer");
    } else {
      showStatus(`Cannot open the print dialog: ${error instanceof Error ? error.message : String(error)}`, true);
    }
  }
}

/** Why the page cannot print the document now. */
function unavailableText(): string {
  if (state === "loading" || state === "document") {
    return loadingText;
  }
  return STATUS[state];
}

/**
 * Tells what to do if the frame does not show the document after a while.
 * A browser that downloads the document leaves the frame empty. Firefox
 * fires no load event for its error page in the frame, which has another
 * origin, like its PDF viewer: the server tells whether it has sent the
 * document. The state stays "loading": a slow viewer can still load the
 * document.
 */
function checkViewer(): void {
  if (state !== "loading") {
    return;
  }
  const url = frameUrl();
  if (url === "about:blank") {
    loadingText = DOWNLOAD_HINT;
    showStatus(loadingText);
    return;
  }
  noViewer = setTimeout(checkViewer, NO_VIEWER_MS);
  if (url === undefined) {
    void documentServed().then((served) => {
      if (!served && state === "loading" && frameUrl() === undefined) {
        loadingText = FAILED_HINT;
        showStatus(loadingText, true);
      }
    });
  }
}
let noViewer = setTimeout(checkViewer, NO_VIEWER_MS);

ui.frame.addEventListener("load", () => {
  frameLoadSeen = true;
  void onFrameLoad();
});
// The frame can have loaded the document before this script runs. The load
// event of the page comes after the load event of the frame.
window.addEventListener("load", () => {
  if (!frameLoadSeen) {
    void onFrameLoad();
  }
});

ui.print.addEventListener("click", printDocument);

/**
 * Ctrl+P (macOS: Cmd+P). With a layout without Latin letters (for example
 * Russian), the key gives another letter, and the browser takes the key at
 * the place of P for Ctrl+P. With another Latin layout (for example Dvorak),
 * the key at the place of P is another letter, not Ctrl+P.
 */
function isPrintKey(event: KeyboardEvent): boolean {
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) {
    return false;
  }
  const key = event.key.toLowerCase();
  return key === "p" || (event.code === "KeyP" && !/^[a-z]$/.test(key));
}

/** Moves the keyboard focus from the frame to this page, so that Ctrl+P reaches the page. */
function focusPage(): void {
  ui.print.focus();
}

// Ctrl+P while the frame has the keyboard focus (for example after a click
// into the document) does not reach this page: the browser prints this page.
// Its print style shows only a note to print again. After that dialog,
// Ctrl+P reaches the page.
window.addEventListener("afterprint", focusPage);

// Ctrl+P on the page outside the frame would print this page, not the
// document. Without a document, the key keeps its function in the browser.
window.addEventListener("keydown", (event) => {
  if (!isPrintKey(event)) {
    return;
  }
  if (documentWindow()) {
    event.preventDefault();
    printDocument();
  } else {
    showStatus(unavailableText());
  }
});

export {};
