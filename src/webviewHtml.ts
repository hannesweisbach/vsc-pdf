/**
 * HTML of the webview page. This module does not import "vscode", so the
 * browser test (test/webview.test.mjs) can build the same page.
 */

export interface WebviewHtmlOptions {
  /** Value of Webview.cspSource. */
  cspSource: string;
  /** Returns the webview URL of a file in dist/webview. */
  asset(path: string): string;
  /** Random value that allows the script elements under the CSP. */
  nonce: string;
  title: string;
  /** Value of the setting pdfLive.defaultZoom. */
  defaultZoom: string;
  /** Value of the setting pdfLive.comments.location. */
  commentsLocation: "left" | "right";
  /** Additional elements at the end of <head>. Used by the browser test only. */
  headExtra?: string;
}

export function buildWebviewHtml(options: WebviewHtmlOptions): string {
  const asset = options.asset;
  const folder = (path: string) => `${asset(path)}/`;
  const config = {
    workerUrl: asset("pdf.worker.min.mjs"),
    cMapUrl: folder("cmaps"),
    standardFontDataUrl: folder("standard_fonts"),
    wasmUrl: folder("wasm"),
    imageResourcesPath: folder("images"),
    defaultZoom: options.defaultZoom,
    commentsLocation: options.commentsLocation,
  };
  // Escape "<" so that no string in the JSON can close the script element.
  const configJson = JSON.stringify(config).replace(/</g, "\\u003c");

  const csp = [
    "default-src 'none'",
    `img-src ${options.cspSource} data: blob:`,
    `style-src ${options.cspSource} 'unsafe-inline'`,
    `font-src ${options.cspSource} data: blob:`,
    // The pdf.js worker compiles WebAssembly image decoders.
    `script-src 'nonce-${options.nonce}' 'wasm-unsafe-eval'`,
    "worker-src blob:",
    `connect-src ${options.cspSource}`,
  ].join("; ");

  return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${asset("pdf_viewer.css")}">
<link rel="stylesheet" href="${asset("viewer.css")}">
<title>${escapeHtml(options.title)}</title>
<script id="pr-config" type="application/json">${configJson}</script>
${options.headExtra ?? ""}</head>
<body>
<div id="pr-toolbar" role="toolbar">
  <span id="pr-sidebar-left-controls" class="pr-toolbar-group">
    <button id="pr-sidebar-left-toggle" class="pr-icon-button" title="Toggle Table of Contents" aria-pressed="true">${ICONS.sidebarLeft}</button>
    <span class="pr-separator"></span>
  </span>
  <button id="pr-back" class="pr-icon-button" title="Back (Alt+Left)">${ICONS.arrowLeft}</button>
  <button id="pr-forward" class="pr-icon-button" title="Forward (Alt+Right)">${ICONS.arrowRight}</button>
  <span class="pr-separator"></span>
  <button id="pr-prev" class="pr-icon-button" title="Previous Page">${ICONS.chevronUp}</button>
  <button id="pr-next" class="pr-icon-button" title="Next Page">${ICONS.chevronDown}</button>
  <input id="pr-page" type="text" inputmode="numeric" autocomplete="off" aria-label="Page number" value="">
  <span id="pr-page-count"></span>
  <span class="pr-separator"></span>
  <button id="pr-zoom-out" class="pr-icon-button" title="Zoom Out">${ICONS.minus}</button>
  <select id="pr-scale" title="Zoom" aria-label="Zoom">
    <option value="auto">Automatic</option>
    <option value="page-actual">Actual Size</option>
    <option value="page-fit">Page Fit</option>
    <option value="page-width">Page Width</option>
    <option id="pr-scale-custom" value="custom" hidden disabled></option>
    <option value="0.5">50%</option>
    <option value="0.75">75%</option>
    <option value="1">100%</option>
    <option value="1.25">125%</option>
    <option value="1.5">150%</option>
    <option value="2">200%</option>
    <option value="3">300%</option>
    <option value="4">400%</option>
  </select>
  <button id="pr-zoom-in" class="pr-icon-button" title="Zoom In">${ICONS.plus}</button>
  <span class="pr-separator"></span>
  <button id="pr-print" class="pr-icon-button" title="Print in Browser" disabled>${ICONS.print}</button>
  <span class="pr-spacer"></span>
  <div class="pr-find">
    <input id="pr-find" type="text" placeholder="Find" aria-label="Find in document" spellcheck="false" autocomplete="off">
    <span id="pr-find-result" aria-live="polite"></span>
    <button id="pr-find-prev" class="pr-icon-button" title="Previous Match (Shift+Enter)">${ICONS.arrowUp}</button>
    <button id="pr-find-next" class="pr-icon-button" title="Next Match (Enter)">${ICONS.arrowDown}</button>
  </div>
  <span id="pr-sidebar-right-controls" class="pr-toolbar-group" hidden>
    <span class="pr-separator"></span>
    <button id="pr-sidebar-right-toggle" class="pr-icon-button" title="Toggle Right Sidebar" aria-pressed="false">${ICONS.sidebarRight}</button>
  </span>
</div>
<div id="pr-main">
  <!-- The TOC is in the left sidebar, as webview/main.ts places it, so that the
       page looks the same before main.js runs. main.ts moves the panels into
       their sidebars and builds the headers again. -->
  <aside id="pr-sidebar-left" class="pr-sidebar" aria-label="Table of Contents">
    <div class="pr-sidebar-header">
      <span class="pr-sidebar-title">Contents</span>
      <div class="pr-sidebar-actions">
        <div id="pr-outline-actions" class="pr-panel-actions">
          <button id="pr-collapse-all" class="pr-icon-button" title="Collapse All">${ICONS.collapseAll}</button>
          <button id="pr-expand-all" class="pr-icon-button" title="Expand All">${ICONS.expandAll}</button>
        </div>
      </div>
    </div>
    <div id="pr-outline" role="tree" aria-label="Table of contents"></div>
  </aside>
  <div id="pr-resizer-left" class="pr-resizer" role="separator" aria-orientation="vertical" title="Drag to resize"></div>
  <div id="pr-viewer-area"></div>
  <aside id="pr-sidebar-right" class="pr-sidebar" hidden>
    <div class="pr-sidebar-header"></div>
  </aside>
  <div id="pr-resizer-right" class="pr-resizer" role="separator" aria-orientation="vertical" title="Drag to resize" hidden></div>
  <div id="pr-message" role="status" hidden></div>
</div>
<div hidden>
  <!-- The comments panel. main.ts puts it into the sidebar of the setting
       pdfLive.comments.location. -->
  <div id="pr-comments-actions" class="pr-panel-actions">
    <button id="pr-comments-to-right" class="pr-icon-button" title="Move to Right Sidebar">${ICONS.moveRight}</button>
    <button id="pr-comments-to-left" class="pr-icon-button" title="Move to Left Sidebar">${ICONS.moveLeft}</button>
  </div>
  <div id="pr-comments" role="listbox" aria-label="Comments"></div>
</div>
<script nonce="${options.nonce}" type="module" src="${asset("main.js")}"></script>
</body>
</html>`;
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

const svg = (path: string) => `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="${path}"/></svg>`;

const ICONS = {
  sidebarLeft: `<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="1.5" y="2.5" width="13" height="11" rx="1"/><path d="M6 2.5v11M2.8 5h1.8M2.8 7h1.8M2.8 9h1.8"/></svg>`,
  sidebarRight: `<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="1.5" y="2.5" width="13" height="11" rx="1"/><path d="M10 2.5v11M11.4 5h1.8M11.4 7h1.8M11.4 9h1.8"/></svg>`,
  // A window with a sidebar, and an arrow towards it.
  moveRight: `<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="1.5" y="2.5" width="13" height="11" rx="1"/><path d="M10 2.5v11M3.5 8h4M6 6l2 2-2 2"/></svg>`,
  moveLeft: `<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="1.5" y="2.5" width="13" height="11" rx="1"/><path d="M6 2.5v11M12.5 8h-4M10 6l-2 2 2 2"/></svg>`,
  chevronUp: svg("M3.5 10 8 5.5l4.5 4.5"),
  chevronDown: svg("M3.5 6 8 10.5 12.5 6"),
  minus: svg("M3 8h10"),
  plus: svg("M3 8h10M8 3v10"),
  arrowUp: svg("M8 13V3M4 7l4-4 4 4"),
  arrowLeft: svg("M13 8H3M7 4 3 8l4 4"),
  arrowRight: svg("M3 8h10M9 4l4 4-4 4"),
  arrowDown: svg("M8 3v10M4 9l4 4 4-4"),
  collapseAll: svg("M4 8.5l4-4 4 4M4 12.5l4-4 4 4"),
  expandAll: svg("M4 3.5l4 4 4-4M4 7.5l4 4 4-4"),
  print: svg("M4.5 5.5v-4h7v4M4.5 11.5h-3v-6h13v6h-3M4.5 9.5h7v5h-7z"),
};
