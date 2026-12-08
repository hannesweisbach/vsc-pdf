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

/** Time after which the page tells that the browser may have downloaded the document. */
const NO_VIEWER_MS = 10_000;

function showStatus(text: string, error = false): void {
  ui.status.textContent = text;
  ui.status.classList.toggle("pr-error", error);
}

/**
 * The window of the frame, when it has loaded the document. Before that, the
 * frame has an empty document. If the browser downloads the document instead
 * of showing it, the frame stays empty.
 */
function documentWindow(): Window | null {
  try {
    const win = ui.frame.contentWindow;
    if (win?.location.href === documentUrl && win.document.readyState === "complete") {
      return win;
    }
  } catch {
    // The document of the frame has another origin.
  }
  return null;
}

/** Opens the print dialog of the PDF viewer in the frame. */
function printDocument(): void {
  const win = documentWindow();
  if (!win) {
    return;
  }
  try {
    // After the dialog, the keys (Ctrl+P too) go to the PDF viewer.
    win.focus();
    win.print();
  } catch (error) {
    showStatus(`Cannot open the print dialog: ${error instanceof Error ? error.message : String(error)}`, true);
  }
}

let printed = false;
const noViewer = setTimeout(() => {
  showStatus("If the document does not appear, the browser has downloaded it. Open the download to print it.");
}, NO_VIEWER_MS);

function onFrameLoad(): void {
  if (printed || !documentWindow()) {
    return;
  }
  printed = true;
  clearTimeout(noViewer);
  ui.print.disabled = false;
  showStatus("If the print dialog does not open, click Print.");
  printDocument();
}

ui.frame.addEventListener("load", onFrameLoad);
// The frame can load before this script runs.
onFrameLoad();

ui.print.addEventListener("click", printDocument);

// Ctrl+P on the page outside the frame would print this page, not the document.
window.addEventListener("keydown", (event) => {
  if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "p") {
    event.preventDefault();
    printDocument();
  }
});

export {};
