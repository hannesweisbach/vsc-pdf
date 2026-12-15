// Browser test of the webview: loads the real webview page in Chrome, sends
// "load" messages like the extension does, and checks the reload behaviour.
//
//   npm run build && ./test/make-fixtures.sh
//   CHROME_PATH=/path/to/chrome npm test    (CHROME_PATH is optional)
//
// The page and its resources are served from two origins, as in VS Code,
// where the webview and the webview resources have different origins.

import * as esbuild from "esbuild";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, extname, join, normalize } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const webviewDir = join(root, "dist", "webview");
const fixtures = join(root, "test", "fixtures");

const MIME = {
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".gif": "image/gif",
  ".html": "text/html",
};

function findChrome() {
  if (process.env.CHROME_PATH) {
    return process.env.CHROME_PATH;
  }
  const candidates = [];
  const base = join(homedir(), ".cache", "puppeteer", "chrome");
  if (existsSync(base)) {
    for (const version of readdirSync(base).sort().reverse()) {
      candidates.push(join(base, version, "chrome-linux64", "chrome"));
    }
  }
  // Installed browsers, for example on the GitHub Actions Ubuntu runner.
  candidates.push("/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser");
  const found = candidates.find((path) => existsSync(path));
  if (!found) {
    throw new Error("Set CHROME_PATH to a Chrome or Chromium binary.");
  }
  return found;
}

function listen(handler) {
  return new Promise((resolve) => {
    const server = createServer(handler);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

/** The print server of the extension (src/printServer.ts does not import "vscode"). */
async function loadPrintServer() {
  const result = await esbuild.build({
    entryPoints: [join(root, "src", "printServer.ts")],
    bundle: true,
    format: "esm",
    platform: "node",
    write: false,
  });
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`);
}

/** The comment writer of the extension (src/pdf does not import "vscode"). */
async function loadCommentWriter() {
  const result = await esbuild.build({
    entryPoints: [join(root, "src", "pdf", "comments.ts")],
    bundle: true,
    format: "esm",
    platform: "node",
    write: false,
  });
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`);
}

/** Values of the form fields of a PDF by field name, read with pdf.js. */
async function pdfFieldValues(bytes) {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes), verbosity: 0 });
  const doc = await task.promise;
  const values = {};
  for (let n = 1; n <= doc.numPages; n++) {
    for (const annotation of await (await doc.getPage(n)).getAnnotations()) {
      if (annotation.fieldName) {
        values[annotation.fieldName] = annotation.fieldValue;
      }
    }
  }
  const pages = doc.numPages;
  await task.destroy();
  return { pages, values };
}

async function buildHtml(resourceOrigin) {
  const result = await esbuild.build({
    entryPoints: [join(root, "src", "webviewHtml.ts")],
    bundle: true,
    format: "esm",
    platform: "neutral",
    write: false,
  });
  const source = result.outputFiles[0].text;
  const { buildWebviewHtml } = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
  const nonce = "testnonce";
  // Stand-in for the VS Code webview API. The state survives a page reload,
  // as the state of a VS Code webview survives a window reload.
  const mock = `<script nonce="${nonce}">
    window.__posted = [];
    window.__state = JSON.parse(sessionStorage.getItem("__state") || "null");
    window.acquireVsCodeApi = () => ({
      postMessage: (m) => window.__posted.push(m),
      getState: () => window.__state,
      setState: (s) => { window.__state = s; sessionStorage.setItem("__state", JSON.stringify(s)); },
    });
  </script>
  <style>
    html {
      --vscode-font-family: system-ui, sans-serif; --vscode-font-size: 13px; --vscode-foreground: #cccccc;
      --vscode-editor-background: #1f1f1f; --vscode-sideBar-background: #181818; --vscode-sideBar-border: #2b2b2b;
      --vscode-editorGroupHeader-tabsBackground: #181818; --vscode-editorGroupHeader-tabsBorder: #2b2b2b;
      --vscode-input-background: #313131; --vscode-input-foreground: #cccccc; --vscode-input-border: #3c3c3c;
      --vscode-dropdown-background: #313131; --vscode-dropdown-foreground: #cccccc; --vscode-dropdown-border: #3c3c3c;
      --vscode-focusBorder: #0078d4; --vscode-icon-foreground: #cccccc; --vscode-descriptionForeground: #9d9d9d;
      --vscode-list-hoverBackground: #2a2d2e; --vscode-list-activeSelectionBackground: #04395e;
      --vscode-list-inactiveSelectionBackground: #37373d; --vscode-inputOption-activeBackground: rgba(36, 137, 219, 0.51);
      --vscode-inputOption-activeBorder: #2488db; --vscode-sideBarSectionHeader-foreground: #cccccc;
    }
  </style>
  <script nonce="${nonce}">document.addEventListener("DOMContentLoaded", () => document.body.classList.add("vscode-dark"));</script>`;
  return buildWebviewHtml({
    cspSource: resourceOrigin,
    asset: (path) => `${resourceOrigin}/${path}`,
    nonce,
    title: "test.pdf",
    defaultZoom: "auto",
    commentsLocation: "left",
    headExtra: mock,
  });
}

/**
 * The webview page with webview/sidebar.ts in place of main.js. The tests of
 * the sidebars make their own panels, in the HTML and CSS of the webview.
 */
async function buildSidebarHtml(html) {
  const result = await esbuild.build({
    entryPoints: [join(root, "webview", "sidebar.ts")],
    bundle: true,
    format: "iife",
    globalName: "PdfLiveSidebar",
    platform: "browser",
    write: false,
  });
  const main = /<script nonce="testnonce" type="module" src="[^"]*\/main\.js"><\/script>/;
  assert.match(html, main);
  return html.replace(main, () => `<script nonce="testnonce">${result.outputFiles[0].text}</script>`);
}

test("webview", async (t) => {
  assert.ok(existsSync(join(webviewDir, "main.js")), "run `npm run build` first");
  assert.ok(existsSync(join(fixtures, "doc-a.pdf")), "run ./test/make-fixtures.sh first");

  const resources = await listen((req, res) => {
    const path = normalize(decodeURIComponent(new URL(req.url, "http://x").pathname)).replace(/^(\.\.[/\\])+/, "");
    const file = join(webviewDir, path);
    if (!file.startsWith(webviewDir) || !existsSync(file)) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, {
      "Content-Type": MIME[extname(file)] ?? "application/octet-stream",
      "Access-Control-Allow-Origin": "*",
    });
    res.end(readFileSync(file));
  });
  const resourceOrigin = `http://127.0.0.1:${resources.address().port}`;
  const html = await buildHtml(resourceOrigin);
  const sidebarHtml = await buildSidebarHtml(html);
  // "localhost" and "127.0.0.1" are different origins.
  const pages = await listen((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(req.url === "/sidebar" ? sidebarHtml : html);
  });
  const pageUrl = `http://localhost:${pages.address().port}/`;

  const browser = await chromium.launch({ executablePath: findChrome(), headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const problems = [];
  page.on("console", (msg) => {
    if (msg.type() === "error" || /Content Security Policy/i.test(msg.text())) {
      problems.push(`console.${msg.type()}: ${msg.text()}`);
    }
  });
  page.on("pageerror", (error) => problems.push(`pageerror: ${error.message}`));
  t.after(async () => {
    await browser.close();
    resources.close();
    pages.close();
  });

  let nextId = 1;
  /** `comments`: what the extension tells about the comments, see CommentInfo in webview/main.ts. */
  async function load(bytes, reload, comments) {
    const id = nextId++;
    await page.evaluate(
      ({ b64, id, reload, comments }) => {
        const binary = atob(b64);
        const data = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
          data[i] = binary.charCodeAt(i);
        }
        window.postMessage({ type: "load", id, data, reload, ...(comments ? { comments } : {}) }, "*");
      },
      { b64: Buffer.from(bytes).toString("base64"), id, reload, comments },
    );
    await page.waitForFunction(
      (id) => window.__posted.some((m) => (m.type === "loaded" || m.type === "loadFailed") && m.id === id),
      id,
      { timeout: 15000 },
    );
    // Password requests have IDs of their own.
    return page.evaluate(
      (id) => window.__posted.find((m) => (m.type === "loaded" || m.type === "loadFailed") && m.id === id),
      id,
    );
  }
  const pdfA = readFileSync(join(fixtures, "doc-a.pdf"));
  const pdfB = readFileSync(join(fixtures, "doc-b.pdf"));
  const pdfForm = readFileSync(join(fixtures, "form.pdf"));

  /** State of the visible view and the TOC. */
  const snapshot = () =>
    page.evaluate(() => {
      const visible = document.querySelectorAll(".pr-viewer-container:not(.pr-staging)");
      const container = visible[0];
      const expanded = [...document.querySelectorAll('.pr-toc-item[aria-expanded="true"]')].map(
        (e) => e.querySelector(".pr-toc-label").textContent,
      );
      return {
        visibleContainers: visible.length,
        containers: document.querySelectorAll(".pr-viewer-container").length,
        scrollTop: container?.scrollTop,
        page: document.getElementById("pr-page").value,
        pageCount: document.getElementById("pr-page-count").textContent,
        scale: document.getElementById("pr-scale").value,
        expanded,
        tocScrollTop: document.getElementById("pr-outline").scrollTop,
        sidebarHidden: document.getElementById("pr-sidebar-left").hidden,
        current: document.querySelector(".pr-toc-row.pr-current .pr-toc-label")?.textContent ?? null,
      };
    });

  const settle = (ms = 400) => page.waitForTimeout(ms);
  const clickTwisty = (title) =>
    page
      .locator(".pr-toc-row", { has: page.locator(".pr-toc-label", { hasText: new RegExp(`^${title}$`) }) })
      .locator(".pr-twisty")
      .click();
  const clickLabel = (title) => page.locator(".pr-toc-label", { hasText: new RegExp(`^${title}$`) }).click();

  /**
   * Counts animation frames during a reload in which the visible container
   * shows no rendered page (a "blank flash").
   */
  async function watchFrames() {
    await page.evaluate(() => {
      window.__frames = { total: 0, blank: 0 };
      window.__watch = true;
      const tick = () => {
        if (!window.__watch) {
          return;
        }
        const containers = document.querySelectorAll(".pr-viewer-container:not(.pr-staging)");
        window.__frames.total++;
        const container = containers[0];
        let rendered = false;
        if (container) {
          const box = container.getBoundingClientRect();
          for (const pageDiv of container.querySelectorAll(".page")) {
            const r = pageDiv.getBoundingClientRect();
            if (r.bottom > box.top && r.top < box.bottom && pageDiv.querySelector("canvas")) {
              rendered = true;
              break;
            }
          }
        }
        if (containers.length !== 1 || !rendered) {
          window.__frames.blank++;
        }
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    return async () => page.evaluate(() => ((window.__watch = false), window.__frames));
  }

  await page.goto(pageUrl);

  await t.test("Print without a document tells why nothing is printed", async () => {
    await page.evaluate(() => window.postMessage({ type: "print" }, "*"));
    await page.waitForFunction(() => !document.getElementById("pr-message").hidden);
    assert.match(await page.textContent("#pr-message"), /no document to print/);
    assert.equal(await page.evaluate(() => window.__posted.filter((m) => m.type === "print").length), 0);
  });

  await t.test("initial load shows the TOC in the sidebar", async () => {
    // Records the texts of the message bar.
    await page.evaluate(() => {
      const message = document.getElementById("pr-message");
      window.__shown = [];
      new MutationObserver(() => message.hidden || window.__shown.push(message.textContent)).observe(message, {
        attributes: true,
        childList: true,
        characterData: true,
        subtree: true,
      });
    });
    const loading = load(pdfA, false);
    await page.evaluate(() => window.postMessage({ type: "print" }, "*"));
    const result = await loading;
    assert.equal(result.type, "loaded");
    assert.ok(
      (await page.evaluate(() => window.__shown)).some((text) => /not loaded yet/.test(text)),
      "Print during the load tells that the document is not loaded yet",
    );
    await page.waitForFunction(() => document.querySelector(".pr-toc-page")?.textContent !== "");
    const s = await snapshot();
    assert.equal(s.sidebarHidden, false);
    assert.equal(s.pageCount, "/ 20");
    const roots = await page.$$eval("#pr-outline > .pr-toc-item > .pr-toc-row .pr-toc-label", (e) => e.map((x) => x.textContent));
    assert.deepEqual(roots, ["Chapter 1", "Chapter 2", "Chapter 3", "Chapter 4", "Chapter 5", "Chapter 6"]);
    assert.deepEqual(s.expanded, [], "bookmarksopen=false: chapters start collapsed");
    const sidebars = await page.evaluate(() => ({
      title: document.querySelector("#pr-sidebar-left .pr-sidebar-title")?.textContent,
      tabs: document.querySelectorAll('[role="tab"]').length,
      toggle: document.getElementById("pr-sidebar-left-toggle").title,
      rightHidden: document.getElementById("pr-sidebar-right").hidden,
      rightToggleHidden: document.getElementById("pr-sidebar-right-controls").hidden,
    }));
    assert.deepEqual(sidebars, {
      title: "Contents",
      tabs: 0,
      toggle: "Toggle Table of Contents",
      rightHidden: true,
      rightToggleHidden: true,
    });
  });

  let before;
  await t.test("expand TOC items, navigate, change zoom", async () => {
    await clickTwisty("Chapter 2");
    await clickTwisty("Chapter 3");
    await clickTwisty("Section 3.2");
    await page.selectOption("#pr-scale", "page-width");
    await settle();
    await clickLabel("Section 3.2");
    await settle();
    // Scroll a bit further, so the position is not at a destination.
    await page.evaluate(() => document.querySelector(".pr-viewer-container:not(.pr-staging)").scrollBy(0, 137));
    await settle(600);
    before = await snapshot();
    assert.deepEqual(before.expanded, ["Chapter 2", "Chapter 3", "Section 3.2"]);
    assert.equal(before.scale, "page-width");
    assert.ok(Number(before.page) > 1);
    assert.equal(before.current, "Section 3.2");
  });

  await t.test("reload with the same file keeps page, scroll position, zoom and TOC", async () => {
    const stop = await watchFrames();
    const result = await load(pdfA, true);
    await settle();
    const frames = await stop();
    assert.equal(result.type, "loaded");
    const after = await snapshot();
    assert.equal(after.page, before.page);
    assert.ok(Math.abs(after.scrollTop - before.scrollTop) <= 1, `scrollTop ${before.scrollTop} -> ${after.scrollTop}`);
    assert.equal(after.scale, "page-width");
    assert.deepEqual(after.expanded, before.expanded);
    assert.equal(after.tocScrollTop, before.tocScrollTop);
    assert.equal(after.containers, 1, "old view destroyed");
    assert.equal(frames.blank, 0, `${frames.blank} of ${frames.total} frames without a rendered page`);
  });

  await t.test("reload with changed content keeps page and expanded TOC items", async () => {
    const stop = await watchFrames();
    const result = await load(pdfB, true);
    await settle();
    const frames = await stop();
    assert.equal(result.type, "loaded");
    const after = await snapshot();
    assert.equal(after.page, before.page);
    assert.deepEqual(after.expanded, before.expanded);
    assert.equal(after.scale, "page-width");
    assert.equal(frames.blank, 0, `${frames.blank} of ${frames.total} frames without a rendered page`);
    assert.equal(await page.locator(".pr-toc-label", { hasText: "Added Section 4.4" }).count(), 1);
  });

  await t.test("a truncated intermediate file does not lose the position", async () => {
    await load(pdfA, true);
    await settle();
    const reference = await snapshot();
    // pdf.js can open a truncated file and show fewer pages.
    const truncated = await load(pdfA.subarray(0, Math.floor(pdfA.length * 0.3)), true);
    await settle();
    const during = await snapshot();
    const final = await load(pdfA, true);
    await settle();
    const after = await snapshot();
    assert.equal(final.type, "loaded");
    assert.equal(after.page, reference.page, `truncated load: ${truncated.type}, page during: ${during.page}`);
    assert.ok(Math.abs(after.scrollTop - reference.scrollTop) <= 1);
    assert.deepEqual(after.expanded, reference.expanded);
  });

  await t.test("a broken file keeps the previous document on screen", async () => {
    const reference = await snapshot();
    const result = await load(Buffer.from("not a pdf"), true);
    assert.equal(result.type, "loadFailed");
    const after = await snapshot();
    assert.equal(after.page, reference.page);
    assert.equal(after.visibleContainers, 1);
    assert.equal(await page.isVisible("#pr-message"), true);
  });

  await t.test("user scrolling after a reload is kept by the next reload", async () => {
    await page.evaluate(() => document.querySelector(".pr-viewer-container:not(.pr-staging)").scrollBy(0, 2500));
    // pdf.js clears the pinned position only for user input events.
    await page.mouse.move(800, 400);
    await page.mouse.wheel(0, 120);
    await settle(600);
    const reference = await snapshot();
    await load(pdfA, true);
    await settle();
    const after = await snapshot();
    assert.equal(after.page, reference.page);
    assert.ok(Math.abs(after.scrollTop - reference.scrollTop) <= 1);
  });

  await t.test("reload keeps the scroll position of a long TOC", async () => {
    await page.click("#pr-expand-all");
    // Scroll the TOC to the end, away from the current entry.
    await page.evaluate(() => {
      const outline = document.getElementById("pr-outline");
      outline.scrollTop = outline.scrollHeight;
    });
    await settle();
    const reference = await snapshot();
    assert.ok(reference.tocScrollTop > 100, `TOC must be scrollable, scrollTop ${reference.tocScrollTop}`);
    await load(pdfB, true);
    await settle();
    const after = await snapshot();
    assert.equal(after.tocScrollTop, reference.tocScrollTop);
    assert.deepEqual(after.expanded, reference.expanded);
    // While the sidebar is hidden (display: none), the scrollTop of the TOC is 0.
    await page.click("#pr-sidebar-left-toggle");
    await page.click("#pr-sidebar-left-toggle");
    assert.equal((await snapshot()).tocScrollTop, reference.tocScrollTop, "after the sidebar was hidden and shown");
    await page.click("#pr-collapse-all");
    for (const title of ["Chapter 2", "Chapter 3", "Section 3.2"]) {
      await clickTwisty(title);
    }
  });

  await t.test("find in document", async () => {
    await page.fill("#pr-find", "Subsection 5.2.1");
    await page.waitForFunction(() => /of/.test(document.getElementById("pr-find-result").textContent), null, { timeout: 5000 });
    const text = await page.textContent("#pr-find-result");
    assert.match(text, /^\d+ of \d+$/);
  });

  /** True if two snapshots show the same page at the same scroll position. */
  const near = (a, b) => {
    const ok = a.page === b.page && Math.abs(a.scrollTop - b.scrollTop) <= 1;
    if (!ok) {
      console.log(`position: page ${a.page} scrollTop ${a.scrollTop}, expected page ${b.page} scrollTop ${b.scrollTop}`);
    }
    return ok;
  };

  await t.test("Back and Forward after a link in the document", async () => {
    await page.fill("#pr-page", "1");
    await page.press("#pr-page", "Enter");
    await settle(600);
    // Page 1 is the table of contents of the LaTeX document, with links.
    // Playwright scrolls an element into view before a click, so scroll first
    // and take the reference position after that.
    const link = page.locator('.pr-viewer-container:not(.pr-staging) a[href="#chapter.4"]').first();
    await link.scrollIntoViewIfNeeded();
    await settle(600);
    const start = await snapshot();
    assert.equal(start.page, "1");
    await link.click();
    await settle(600);
    const target = await snapshot();
    assert.notEqual(target.page, "1");
    assert.equal(await page.isEnabled("#pr-forward"), false);

    await page.click("#pr-back");
    await settle(600);
    assert.ok(near(await snapshot(), start), "toolbar Back");
    await page.click("#pr-forward");
    await settle(600);
    assert.ok(near(await snapshot(), target), "toolbar Forward");

    // Command from the extension (keybinding).
    await page.evaluate(() => window.postMessage({ type: "navigate", direction: "back" }, "*"));
    await settle(600);
    assert.ok(near(await snapshot(), start), "navigate message");

    // Mouse button 5 (Forward).
    await page.evaluate(() =>
      document
        .querySelector(".pr-viewer-container:not(.pr-staging)")
        .dispatchEvent(new MouseEvent("mouseup", { button: 4, bubbles: true })),
    );
    await settle(600);
    assert.ok(near(await snapshot(), target), "mouse Forward button");

    // The history stays across a reload.
    await load(pdfA, true);
    await settle();
    await page.click("#pr-back");
    await settle(600);
    assert.ok(near(await snapshot(), start), "Back after a reload");
    const last = await page.evaluate(() => window.__posted.filter((m) => m.type === "history").at(-1));
    assert.deepEqual(last, { type: "history", canGoBack: true, canGoForward: true });
  });

  await t.test("sidebar state survives a reload", async () => {
    await page.click("#pr-sidebar-left-toggle");
    await load(pdfA, true);
    await settle();
    assert.equal((await snapshot()).sidebarHidden, true);
    await page.click("#pr-sidebar-left-toggle");
    assert.equal((await snapshot()).sidebarHidden, false);
  });

  await t.test("the saved sidebar of version 0.2.0 becomes the left sidebar", async () => {
    await page.evaluate(() => {
      const { sidebars, ...rest } = window.__state;
      sessionStorage.setItem("__state", JSON.stringify({ ...rest, sidebarVisible: false, sidebarWidth: 300 }));
    });
    await page.reload();
    await load(pdfA, false);
    await settle();
    assert.equal((await snapshot()).sidebarHidden, true);
    await page.click("#pr-sidebar-left-toggle");
    const width = () => page.evaluate(() => document.getElementById("pr-sidebar-left").getBoundingClientRect().width);
    assert.equal(await width(), 300);
    await page.dblclick("#pr-resizer-left");
    assert.equal(await width(), 280);
    await settle();
    assert.deepEqual(await page.evaluate(() => window.__state.sidebars.left), { visible: true, width: 280, active: "contents" });
  });

  await t.test("state is restored when the webview is re-created", async () => {
    await clickLabel("Section 2.1");
    await settle(800);
    const reference = await snapshot();
    await page.reload();
    // Control for the blank-frame detector: a first load has no previous
    // view, so the detector must report blank frames here.
    const stop = await watchFrames();
    await load(pdfA, false);
    await page.waitForFunction(() => document.querySelector(".pr-toc-page")?.textContent !== "");
    await settle(800);
    const frames = await stop();
    assert.ok(frames.blank > 0, "the blank-frame detector found no blank frame on a first load");
    const after = await snapshot();
    assert.equal(after.page, reference.page);
    assert.equal(after.scale, "page-width");
    assert.deepEqual(after.expanded, reference.expanded);
  });

  /** Sends a link fragment as the extension does, see PdfEditorProvider. */
  const showFragment = (fragment) =>
    page.evaluate((fragment) => window.postMessage({ type: "showFragment", fragment }, "*"), fragment);
  /** The position that the webview stores with setState(). */
  const savedLocation = () => page.evaluate(() => window.__state.location);

  let chapter4;
  await t.test("link fragment: page and zoom", async () => {
    await page.selectOption("#pr-scale", "page-width");
    await clickLabel("Chapter 1");
    await settle(600);
    const start = await snapshot();

    await showFragment("page=5");
    await settle(600);
    assert.equal((await snapshot()).page, "5");
    await page.click("#pr-back");
    await settle(600);
    assert.ok(near(await snapshot(), start), "Back returns to the position before the link");

    await showFragment("page=7&zoom=200");
    await settle(600);
    let s = await snapshot();
    assert.equal(s.page, "7");
    assert.equal(s.scale, "2");

    await showFragment("zoom=page-fit");
    await settle(600);
    s = await snapshot();
    assert.equal(s.page, "7", "zoom without page stays on the page");
    assert.equal(s.scale, "page-fit");

    // Zoom 100 %, the top of the view at y = 300 (PDF coordinates) of page 3.
    await showFragment("page=3&zoom=100,0,300");
    await settle(600);
    s = await snapshot();
    assert.equal(s.page, "3");
    assert.equal(s.scale, "1");
    const location = await savedLocation();
    assert.equal(location.pageNumber, 3);
    assert.ok(Math.abs(location.top - 300) <= 1, `top ${location.top}`);

    await showFragment("page=2&zoom=FitH,500");
    await settle(600);
    s = await snapshot();
    assert.equal(s.page, "2");
    assert.equal(s.scale, "page-width");
  });

  await t.test("link fragment: named and explicit destinations", async () => {
    await page.selectOption("#pr-scale", "page-width");
    await clickLabel("Chapter 4");
    await settle(600);
    chapter4 = await snapshot();

    for (const fragment of ["nameddest=chapter.4", "chapter.4", "page=2&nameddest=chapter.4"]) {
      await showFragment("page=1");
      await settle(600);
      assert.equal((await snapshot()).page, "1");
      await showFragment(fragment);
      await settle(600);
      assert.ok(near(await snapshot(), chapter4), fragment);
    }

    // Explicit destination: page index 1 (page 2), fit the page.
    await showFragment('[1,{"name":"Fit"}]');
    await settle(600);
    const s = await snapshot();
    assert.equal(s.page, "2");
    assert.equal(s.scale, "page-fit");
  });

  /**
   * The find result "<current> of <total>", after `changed(arg)` is true in
   * the page and the text has not changed for 300 ms. pdf.js increases the
   * total while it searches the pages.
   */
  async function findResult(changed, arg = null) {
    await page.waitForFunction(changed, arg, { timeout: 5000 });
    let last = null;
    for (let i = 0; i < 30; i++) {
      const text = await page.textContent("#pr-find-result");
      if (text === last) {
        const [, current, total] = text.match(/^(\d+) of (\d+)$/).map(Number);
        return { text, current, total };
      }
      last = text;
      await settle(300);
    }
    assert.fail(`the find result does not settle: ${last}`);
  }

  await t.test("link fragment: search and pagemode", async () => {
    await showFragment("search=Subsection 5.2.1&phrase=true");
    const phrase = await findResult(() => / of /.test(document.getElementById("pr-find-result").textContent));
    assert.equal(await page.inputValue("#pr-find"), "Subsection 5.2.1");
    assert.equal(phrase.text, "1 of 2", "the heading and its line in the table of contents");

    // Without phrase=true, each word is found.
    await showFragment("search=Subsection 5.2.1");
    const words = await findResult(() => !/ of 2$/.test(document.getElementById("pr-find-result").textContent));
    assert.ok(words.total > phrase.total, words.text);

    // Enter in the find field goes to the next match of the same words. pdf.js
    // starts the search on the current page, so the first match shown is not
    // necessarily match 1.
    await page.press("#pr-find", "Enter");
    const next = await findResult((text) => document.getElementById("pr-find-result").textContent !== text, words.text);
    assert.equal(next.text, `${(words.current % words.total) + 1} of ${words.total}`);
    await page.press("#pr-find", "Escape");

    await showFragment("pagemode=none");
    assert.equal((await snapshot()).sidebarHidden, true);
    await showFragment("pagemode=thumbs");
    assert.equal((await snapshot()).sidebarHidden, true, "no thumbnails: no change");
    await showFragment("pagemode=bookmarks");
    assert.equal((await snapshot()).sidebarHidden, false);
  });

  await t.test("a link fragment replaces the saved position when the webview opens", async () => {
    // The saved state has the zoom page-width and a position on page 2.
    await page.selectOption("#pr-scale", "page-width");
    await settle(600);
    assert.equal((await savedLocation()).pageNumber, 2);
    await page.reload();
    await showFragment("nameddest=chapter.4");
    await load(pdfA, false);
    await page.waitForFunction(() => document.querySelector(".pr-toc-page")?.textContent !== "");
    await settle(800);
    assert.ok(near(await snapshot(), chapter4), "the view shows the target of the fragment");
    assert.equal(await page.isEnabled("#pr-back"), false, "the jump to the initial fragment is not in the history");

    // A reload keeps the position of the target.
    await load(pdfB, true);
    await settle();
    const after = await snapshot();
    assert.equal(after.page, chapter4.page);
  });

  const { PrintServer } = await loadPrintServer();
  const printServer = new PrintServer(webviewDir);
  /** Number of print jobs: each job gets its own file, so that no job replaces another. */
  let printJobs = 0;
  t.after(() => printServer.dispose());
  const printProblems = [];

  /** The last "print" message of the webview, with the document as a Buffer. */
  const lastPrintMessage = async () => {
    const message = await page.evaluate(() => {
      const posted = window.__posted.filter((m) => m.type === "print");
      const last = posted.at(-1);
      if (!last) {
        return null;
      }
      let binary = "";
      for (const byte of last.data) {
        binary += String.fromCharCode(byte);
      }
      return { keys: Object.keys(last).sort(), data: btoa(binary), count: posted.length };
    });
    return message && { ...message, data: Buffer.from(message.data, "base64") };
  };

  await t.test("the Print button sends the document on screen", async () => {
    await load(pdfA, true);
    await settle();
    assert.equal(await page.isEnabled("#pr-print"), true);
    await page.click("#pr-print");
    await page.waitForFunction(() => window.__posted.some((m) => m.type === "print"));
    const message = await lastPrintMessage();
    assert.deepEqual(message.keys, ["data", "type"]);
    assert.ok(message.data.equals(pdfA), "the bytes of the file");

    // Command from the extension (PDF Live: Print..., Ctrl+P), after the
    // time in which repeated requests are ignored.
    await settle(1100);
    await page.evaluate(() => window.postMessage({ type: "print" }, "*"));
    await page.waitForFunction(() => window.__posted.filter((m) => m.type === "print").length === 2);
    assert.ok((await lastPrintMessage()).data.equals(pdfA));
  });

  await t.test("a double click on Print sends the document once", async () => {
    await settle(1100);
    await page.dblclick("#pr-print");
    await page.evaluate(() => window.postMessage({ type: "print" }, "*"));
    await settle(500);
    assert.equal((await lastPrintMessage()).count, 3);
    await settle(1100);
  });

  await t.test("a held Ctrl+P sends the document once", async () => {
    // The key repeats: VS Code runs the command for each repeat. 2.5 s is
    // longer than the time in which a repeated request is ignored.
    await page.evaluate(async () => {
      for (let i = 0; i < 50; i++) {
        window.postMessage({ type: "print" }, "*");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    });
    await settle(500);
    assert.equal((await lastPrintMessage()).count, 4);
    await settle(1100);
  });

  await t.test("values typed into form fields are in the printed document", async () => {
    await load(pdfForm, true);
    await settle();
    const field = page.locator(".pr-viewer-container:not(.pr-staging) .textWidgetAnnotation input").first();
    await field.fill("Printed value");
    await page.click("#pr-print");
    await page.waitForFunction(() => window.__posted.filter((m) => m.type === "print").length === 5);
    const { data } = await lastPrintMessage();
    // An incremental update: the file, then the changed objects.
    assert.ok(data.length > pdfForm.length && data.subarray(0, pdfForm.length).equals(pdfForm));
    assert.deepEqual(await pdfFieldValues(data), { pages: 2, values: { name: "Printed value" } });
    assert.deepEqual(await pdfFieldValues(pdfForm), { pages: 2, values: { name: "" } }, "the file is unchanged");
    await load(pdfA, true);
    await settle();
  });

  await t.test("keys typed into a form field are text, not shortcuts", async () => {
    await load(pdfForm, true);
    await settle();
    const field = page.locator(".pr-viewer-container:not(.pr-staging) .textWidgetAnnotation input").first();
    // The focus scrolls the field into view: the page of the field is the current one.
    await field.fill("");
    await settle();
    const before = await snapshot();
    // Real key events: n, j, p, k, +, = and - are shortcuts on the pages.
    await field.pressSequentially("john 555-1234 n=+k");
    assert.equal(await field.inputValue(), "john 555-1234 n=+k");
    const after = await snapshot();
    assert.equal(after.page, before.page, "no other page");
    assert.equal(after.scale, before.scale, "no other zoom");

    // On the pages, the keys are shortcuts again.
    await page.locator(".pr-viewer-container:not(.pr-staging)").focus();
    await page.keyboard.press("n");
    await page.waitForFunction(() => document.getElementById("pr-page").value === "2");
    await load(pdfA, true);
    await settle();
  });

  await t.test("a password prompt that closed without a password can be opened again", async () => {
    const pdfEncrypted = readFileSync(join(fixtures, "encrypted.pdf"));
    const requests = () => page.evaluate(() => window.__posted.filter((m) => m.type === "passwordRequest"));
    const answer = (id, password) => page.evaluate((m) => window.postMessage(m, "*"), { type: "password", id, password });
    const known = (await requests()).length;
    const waitForRequest = async (count) => {
      await page.waitForFunction((n) => window.__posted.filter((m) => m.type === "passwordRequest").length === n, count);
      return (await requests()).at(-1);
    };

    // VS Code closes the prompt, for example for Quick Open.
    const loading = load(pdfEncrypted, true);
    const first = await waitForRequest(known + 1);
    assert.equal(first.incorrect, false);
    await answer(first.id, null);
    const failed = await loading;
    assert.equal(failed.type, "loadFailed");
    assert.equal(failed.passwordCancelled, true, "the extension does not retry by itself");
    assert.match(await page.textContent("#pr-message"), /password protected/);
    // A click on the text does not hide the message with its button.
    const box = await page.locator("#pr-message").boundingBox();
    await page.mouse.click(box.x + 20, box.y + box.height / 2);
    assert.equal(await page.isVisible("#pr-message .pr-message-action"), true);

    // Enter Password asks the extension to send the file again, and pdf.js
    // asks for the password again.
    await page.click("#pr-message .pr-message-action");
    assert.equal(await page.isHidden("#pr-message"), true, "the button hides the message");
    assert.equal(await page.evaluate(() => window.__posted.at(-1).type), "reload");
    const again = load(pdfEncrypted, true);
    const againId = nextId - 1;
    const second = await waitForRequest(known + 2);
    assert.notEqual(second.id, first.id);
    // A late answer to the closed prompt does not answer the new one.
    await answer(first.id, "secret");
    await settle(300);
    const finished = (id) =>
      page.evaluate((id) => window.__posted.some((m) => (m.type === "loaded" || m.type === "loadFailed") && m.id === id), id);
    assert.equal(await finished(againId), false, "still waiting for the password");
    await answer(second.id, "secret");
    assert.equal((await again).type, "loaded");
    await settle();
    const encryptedPages = (await snapshot()).pageCount;
    await load(pdfA, true);
    await settle();
    assert.equal(encryptedPages, (await snapshot()).pageCount, "the document of doc-a.pdf");
  });

  /**
   * Opens the print page of a job in a new tab. window.print() of every frame
   * is replaced: it counts the calls.
   */
  async function openPrintPage(job) {
    const url = await printServer.add({ title: "test.pdf", source: `file:///test-${++printJobs}.pdf`, ...job });
    const tab = await browser.newPage({ viewport: { width: 1000, height: 800 } });
    const origin = new URL(url).origin;
    tab.on("console", (msg) => {
      // Messages of the PDF viewer of the browser are not ours.
      if (msg.location().url.startsWith(origin) && (msg.type() === "error" || /Content Security Policy/i.test(msg.text()))) {
        printProblems.push(`console.${msg.type()}: ${msg.text()}`);
      }
    });
    tab.on("pageerror", (error) => printProblems.push(`pageerror: ${error.message}`));
    await tab.addInitScript(() => {
      window.__printCalls = 0;
      window.print = () => window.__printCalls++;
    });
    await tab.goto(url);
    return { tab, url };
  }

  /** The frame of the print page that shows the document. */
  const documentFrame = (tab) => tab.mainFrame().childFrames().find((frame) => frame.url().endsWith("/document.pdf"));

  /** Waits until window.print() of the document frame was called `count` times. */
  async function waitForPrints(tab, count) {
    await tab.waitForFunction(
      (n) => document.getElementById("pr-document").contentWindow?.__printCalls === n,
      count,
      { timeout: 15000 },
    );
  }

  await t.test("the print page shows the document in the browser and opens its print dialog", async () => {
    const { tab } = await openPrintPage({ data: new Uint8Array(pdfA) });
    await waitForPrints(tab, 1);
    assert.equal(await tab.title(), "test.pdf");
    assert.equal(await tab.evaluate(() => window.__printCalls), 0, "not the print dialog of the page itself");
    assert.ok(documentFrame(tab), "the frame shows document.pdf");
    // The PDF viewer of Chrome is an extension frame in another process. It
    // can come after the print call, which follows the load of document.pdf.
    const viewerFrame = () => tab.frames().find((frame) => frame.url().startsWith("chrome-extension://"));
    for (let i = 0; i < 100 && !viewerFrame(); i++) {
      await tab.waitForTimeout(50);
    }
    assert.ok(
      viewerFrame(),
      `the PDF viewer of Chrome shows the document (chrome-headless-shell has none). Frames: ${tab
        .frames()
        .map((frame) => frame.url())
        .join(", ")}`,
    );
    assert.equal(await tab.evaluate(() => document.getElementById("pr-document").contentDocument.contentType), "application/pdf");
    assert.match(await tab.textContent("#pr-status"), /click Print/);

    // A second try: the Print button, and Ctrl+P outside the frame.
    assert.equal(await tab.isEnabled("#pr-print"), true);
    await tab.click("#pr-print");
    await waitForPrints(tab, 2);
    await tab.focus("#pr-print");
    await tab.keyboard.press("Control+P");
    await waitForPrints(tab, 3);
    assert.equal(await tab.evaluate(() => window.__printCalls), 0);

    // A reload loads the document again.
    await tab.reload();
    await waitForPrints(tab, 1);
    await tab.close();
  });

  await t.test("after a print dialog, Ctrl+P reaches the print page, not the frame", async () => {
    const { tab } = await openPrintPage({ data: new Uint8Array(pdfA) });
    await waitForPrints(tab, 1);
    // With the keyboard focus in the frame, Chrome and Firefox print the
    // print page at Ctrl+P, not the document.
    const focused = () => tab.evaluate(() => document.activeElement?.id);
    assert.equal(await focused(), "pr-print", "the page has the focus after the dialog");

    // A click into the document gives the frame the focus: Ctrl+P does not
    // reach the page, and the browser prints the page. It shows only a note.
    const box = await tab.locator("#pr-document").boundingBox();
    await tab.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await tab.waitForFunction(() => document.activeElement?.id === "pr-document");
    await tab.emulateMedia({ media: "print" });
    const shown = await tab.evaluate(() =>
      ["pr-bar", "pr-document", "pr-print-note"].map((id) => getComputedStyle(document.getElementById(id)).display),
    );
    assert.deepEqual(shown, ["none", "none", "block"]);
    assert.match(await tab.textContent("#pr-print-note"), /Close this dialog, then press Ctrl\+P again/);
    await tab.emulateMedia({ media: null });
    await tab.evaluate(() => window.dispatchEvent(new Event("afterprint")));
    assert.equal(await focused(), "pr-print", "after that dialog, Ctrl+P reaches the page again");
    await tab.close();
  });

  /** Dispatches a keydown of Ctrl and a key on the print page. true if the page prevented the default. */
  const pressCtrl = (tab, key, code) =>
    tab.evaluate(
      ([key, code]) => !window.dispatchEvent(new KeyboardEvent("keydown", { key, code, ctrlKey: true, cancelable: true })),
      [key, code],
    );
  const printCalls = (tab) => tab.evaluate(() => document.getElementById("pr-document").contentWindow?.__printCalls);

  await t.test("Ctrl+P on the print page with other keyboard layouts", async () => {
    const { tab } = await openPrintPage({ data: new Uint8Array(pdfA) });
    await waitForPrints(tab, 1);
    assert.equal(await pressCtrl(tab, "з", "KeyP"), true, "Russian: the key at the place of P");
    await waitForPrints(tab, 2);
    assert.equal(await pressCtrl(tab, "p", "KeyR"), true, "Dvorak: P");
    await waitForPrints(tab, 3);
    assert.equal(await pressCtrl(tab, "l", "KeyP"), false, "Dvorak: L, at the place of P in QWERTY");
    assert.equal(await pressCtrl(tab, "ц", "KeyW"), false, "Russian: another key");
    assert.equal(await printCalls(tab), 3);
    await tab.close();
  });

  await t.test("the print page prints after a link in the document and tells when the frame has left it", async () => {
    const { tab } = await openPrintPage({ data: new Uint8Array(pdfA) });
    await waitForPrints(tab, 1);
    // A link to a place in the document: the PDF viewer can change the fragment.
    await tab.evaluate(() => (document.getElementById("pr-document").contentWindow.location.hash = "page=2"));
    await tab.click("#pr-print");
    await waitForPrints(tab, 2);
    assert.equal(await pressCtrl(tab, "p", "KeyP"), true);
    await waitForPrints(tab, 3);

    // A link to another page.
    await tab.evaluate(() => (document.getElementById("pr-document").contentWindow.location.href = "about:blank"));
    await tab.waitForFunction(() => /no longer shows the document/.test(document.getElementById("pr-status").textContent));
    await tab.evaluate(() => (document.getElementById("pr-status").textContent = ""));
    await tab.click("#pr-print");
    assert.match(await tab.textContent("#pr-status"), /no longer shows the document/);
    await tab.evaluate(() => (document.getElementById("pr-status").textContent = ""));
    assert.equal(await pressCtrl(tab, "p", "KeyP"), false, "not prevented: the key keeps its function in the browser");
    assert.match(await tab.textContent("#pr-status"), /no longer shows the document/);
    assert.equal(await tab.evaluate(() => window.__printCalls), 0);
    await tab.close();
  });

  await t.test("a page of another origin in the frame is not the document", async () => {
    const { tab } = await openPrintPage({ data: new Uint8Array(pdfA) });
    await waitForPrints(tab, 1);
    // A link in the document to another site. The CSP of the print page
    // blocks it: Chrome shows an error page of another origin in the frame.
    await tab.evaluate((href) => (document.getElementById("pr-document").contentWindow.location.href = href), pageUrl);
    await tab.waitForFunction(() => /no longer shows the document/.test(document.getElementById("pr-status").textContent));
    await tab.evaluate(() => (document.getElementById("pr-status").textContent = ""));
    await tab.click("#pr-print");
    assert.match(await tab.textContent("#pr-status"), /no longer shows the document/);
    assert.equal(await pressCtrl(tab, "p", "KeyP"), false, "not prevented: the key keeps its function in the browser");
    await tab.close();
  });

  await t.test("the print page does not print an error reply in place of the document", async () => {
    const url = await printServer.add({ title: "test.pdf", source: `file:///test-${++printJobs}.pdf`, data: new Uint8Array(pdfA) });
    const tab = await browser.newPage();
    // As for a print page whose job has expired meanwhile.
    await tab.route("**/document.pdf", (route) =>
      route.fulfill({ status: 404, contentType: "text/plain; charset=utf-8", body: "This print page has expired." }),
    );
    await tab.addInitScript(() => {
      window.__printCalls = 0;
      window.print = () => window.__printCalls++;
    });
    await tab.goto(url);
    await tab.waitForFunction(() => /did not send the document/.test(document.getElementById("pr-status").textContent));
    assert.match(await tab.evaluate(() => document.getElementById("pr-document").contentDocument.body.textContent), /expired/);
    assert.equal(await printCalls(tab), 0);
    assert.equal(await tab.evaluate(() => window.__printCalls), 0);
    assert.equal(await tab.isDisabled("#pr-print"), true);
    assert.equal(await pressCtrl(tab, "p", "KeyP"), false);
    assert.match(await tab.textContent("#pr-status"), /did not send the document/, "Ctrl+P keeps the reason");
    await tab.close();
  });

  await t.test("a network error in place of the document is not taken for a PDF viewer", async () => {
    const url = await printServer.add({ title: "test.pdf", source: `file:///test-${++printJobs}.pdf`, data: new Uint8Array(pdfA) });
    const tab = await browser.newPage();
    // As for a server that stops, or a remote tunnel that breaks: Chrome
    // shows its error page, which has another origin.
    await tab.route("**/document.pdf", (route) => route.abort("connectionreset"));
    await tab.goto(url);
    await tab.waitForFunction(() => /could not load the document/.test(document.getElementById("pr-status").textContent));
    assert.equal(await tab.isDisabled("#pr-print"), true);
    assert.equal(await pressCtrl(tab, "p", "KeyP"), false);
    assert.match(await tab.textContent("#pr-status"), /could not load the document/);
    await tab.close();
  });

  await t.test("the print page shows the document also without its script", async () => {
    const url = await printServer.add({ title: "test.pdf", source: `file:///test-${++printJobs}.pdf`, data: new Uint8Array(pdfA) });
    const tab = await browser.newPage();
    // As for a content blocker.
    await tab.route("**/print.js", (route) => route.abort("blockedbyclient"));
    await tab.goto(url);
    await tab.waitForFunction(
      () => document.getElementById("pr-document").contentDocument?.contentType === "application/pdf",
      undefined,
      { timeout: 15000 },
    );
    await tab.close();
  });

  await t.test("Ctrl+P before the document has loaded leaves the key to the browser", async () => {
    const url = await printServer.add({ title: "test.pdf", source: `file:///test-${++printJobs}.pdf`, data: new Uint8Array(pdfA) });
    const tab = await browser.newPage();
    let release;
    const held = new Promise((resolve) => (release = resolve));
    await tab.route("**/document.pdf", async (route) => {
      await held;
      await route.continue();
    });
    await tab.addInitScript(() => {
      window.__printCalls = 0;
      window.print = () => window.__printCalls++;
    });
    await tab.goto(url, { waitUntil: "domcontentloaded" });
    const ctrlP = () =>
      tab.evaluate(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "p", ctrlKey: true, cancelable: true })));
    assert.equal(await ctrlP(), true, "not prevented: the browser prints the page");
    assert.match(await tab.textContent("#pr-status"), /not loaded yet/);

    release();
    await waitForPrints(tab, 1);
    assert.equal(await ctrlP(), false, "prevented: the page prints the document");
    await waitForPrints(tab, 2);
    await tab.close();
  });

  await t.test("the print page prints the document with the form values", async () => {
    const { data } = await lastPrintMessage();
    const { tab, url } = await openPrintPage({ data: new Uint8Array(data) });
    await waitForPrints(tab, 1);
    const served = Buffer.from(await (await fetch(new URL("document.pdf", url))).arrayBuffer());
    assert.ok(served.equals(data));
    await tab.close();
  });

  await t.test("a reload while the document is read for printing prints the new document", async () => {
    await load(pdfForm, true);
    await settle(1100);
    await page.locator(".pr-viewer-container:not(.pr-staging) .textWidgetAnnotation input").first().fill("Lost value");
    // The worker gets no request for the copy with the form values, so the
    // copy never comes. The requests for the new document go through.
    await page.evaluate(() => {
      const post = Worker.prototype.postMessage;
      window.__restoreWorker = () => (Worker.prototype.postMessage = post);
      Worker.prototype.postMessage = function (message, ...rest) {
        if (message?.action === "SaveDocument") {
          window.__saveHeld = true;
          return;
        }
        return post.call(this, message, ...rest);
      };
    });
    const count = await page.evaluate(() => window.__posted.filter((m) => m.type === "print").length);
    try {
      await page.click("#pr-print");
      await page.waitForFunction(() => window.__saveHeld);
      await load(pdfA, true);
      await page.waitForFunction((n) => window.__posted.filter((m) => m.type === "print").length === n + 1, count, {
        timeout: 10000,
      });
    } finally {
      await page.evaluate(() => window.__restoreWorker());
    }
    assert.ok((await lastPrintMessage()).data.equals(pdfA), "the new document");
    assert.equal(await page.isHidden("#pr-message"), true, "no error message");
  });

  await t.test("the webview tells the extension when it gets and loses the keyboard focus", async () => {
    await page.evaluate(() => {
      window.dispatchEvent(new Event("blur"));
      window.dispatchEvent(new Event("focus"));
    });
    const focus = await page.evaluate(() => window.__posted.filter((m) => m.type === "focus").map((m) => m.focused));
    assert.equal(typeof focus[0], "boolean", "the first message tells the focus at the start");
    assert.deepEqual(focus.slice(-2), [false, true]);

    // The extension asks when the panel becomes active again.
    const count = focus.length;
    await page.evaluate(() => window.postMessage({ type: "checkFocus" }, "*"));
    await page.waitForFunction((n) => window.__posted.filter((m) => m.type === "focus").length === n + 1, count);
    const answer = await page.evaluate(() => [
      window.__posted.filter((m) => m.type === "focus").at(-1).focused,
      document.hasFocus(),
    ]);
    assert.equal(answer[0], answer[1], "the answer is document.hasFocus()");
  });

  /** Sends a message as the extension does, and waits until the webview has handled it. */
  const post = (message) =>
    page.evaluate(
      (message) =>
        new Promise((resolve) => {
          // After the listener of the webview, which was added first.
          window.addEventListener("message", () => resolve(), { once: true });
          window.postMessage(message, "*");
        }),
      message,
    );
  const pdfComments = readFileSync(join(fixtures, "comments.pdf"));
  /** The comments in the list. Dates depend on the time zone: only whether one is shown. */
  const commentList = () =>
    page.$$eval("#pr-comments > .pr-comment", (elements) => {
      const body = (root) => {
        const text = (selector) => root.querySelector(`:scope > ${selector}`)?.textContent ?? null;
        return {
          author: text(".pr-comment-head > .pr-comment-author"),
          dated: root.querySelector(":scope > .pr-comment-head > .pr-comment-date") !== null,
          marked: text(".pr-comment-marked"),
          text: text(".pr-comment-text"),
          kind: text(".pr-comment-kind"),
        };
      };
      return elements.map((e) => ({
        ...body(e),
        page: e.querySelector(":scope > .pr-comment-head > .pr-comment-page").textContent,
        selected: e.getAttribute("aria-selected") === "true",
        replies: [...e.querySelectorAll(":scope > .pr-comment-reply")].map((r) => {
          const { author, text, dated } = body(r);
          return `${author}: ${text}${dated ? "" : " (no date)"}`;
        }),
      }));
    });
  /** Where the comments are and what the sidebars show. */
  const commentSidebars = () =>
    page.evaluate(() => {
      const side = (s) => {
        const sidebar = document.getElementById(`pr-sidebar-${s}`);
        return {
          hidden: sidebar.hidden,
          title: sidebar.querySelector(".pr-sidebar-title")?.textContent ?? null,
          tabs: [...sidebar.querySelectorAll('[role="tab"]')].map((t) => t.textContent),
          selected: sidebar.querySelector('[role="tab"][aria-selected="true"]')?.textContent ?? null,
          controls: !document.getElementById(`pr-sidebar-${s}-controls`).hidden,
        };
      };
      return {
        left: side("left"),
        right: side("right"),
        comments: document.getElementById("pr-comments").closest(".pr-sidebar")?.id ?? null,
        commentsShown: document.getElementById("pr-comments").checkVisibility(),
        moveButton: ["left", "right"].find((s) => !document.getElementById(`pr-comments-to-${s}`).hidden),
      };
    });
  const commentsPdfList = [
    {
      author: "Anna",
      dated: true,
      marked: null,
      text: "Cite the 2019 paper here.",
      kind: null,
      page: "1",
      selected: false,
      replies: ["Bob: Done.", "Anna: Thanks."],
    },
    {
      author: "Bob",
      dated: true,
      marked: "This sentence is marked.",
      text: "Rephrase this sentence.",
      kind: null,
      page: "1",
      selected: false,
      replies: [],
    },
    { author: "Anna", dated: true, marked: "Remove these words.", text: null, kind: "Strikeout", page: "2", selected: false, replies: [] },
    { author: "Carl", dated: false, marked: null, text: "A note without a date.", kind: null, page: "2", selected: false, replies: [] },
  ];

  await t.test("comments: a document with comments shows them in the sidebar", async () => {
    await page.evaluate(() => sessionStorage.removeItem("__state"));
    await page.reload();
    assert.equal((await load(pdfComments, false)).type, "loaded");
    await page.waitForFunction(() => document.querySelectorAll("#pr-comments > .pr-comment").length > 0);
    // The document has no outline: the sidebar opens for the comments.
    assert.deepEqual(await commentSidebars(), {
      left: { hidden: false, title: null, tabs: ["Contents", "Comments4"], selected: "Comments4", controls: true },
      right: { hidden: true, title: null, tabs: [], selected: null, controls: false },
      comments: "pr-sidebar-left",
      commentsShown: true,
      moveButton: "right",
    });
    // The hidden note of Eve is not in the list.
    assert.deepEqual(await commentList(), commentsPdfList);
    await page.waitForFunction(() => window.__state?.location);
  });

  await t.test("comments: a click on a comment goes to its annotation, and Back returns", async () => {
    const before = await savedLocation();
    await page.locator(".pr-comment", { hasText: "Carl" }).click();
    await page.waitForFunction(() => document.querySelector(".pr-comment-flash"));
    // The flash is on the page of the comment.
    assert.equal(await page.evaluate(() => document.querySelector(".pr-comment-flash").closest(".page").dataset.pageNumber), "2");
    await settle(600);
    const location = await savedLocation();
    assert.equal(location.pageNumber, 2);
    // The top of the note is at y = 676; the view shows half an inch above it.
    assert.ok(Math.abs(location.top - (676 + 36)) <= 3, `top ${location.top}`);
    assert.deepEqual(
      (await commentList()).map((c) => c.selected),
      [false, false, false, true],
    );
    assert.equal(await page.evaluate(() => document.activeElement.textContent.startsWith("Carl")), true);

    await page.evaluate(() => window.postMessage({ type: "navigate", direction: "back" }, "*"));
    await settle(600);
    const back = await savedLocation();
    assert.equal(back.pageNumber, before.pageNumber);
    assert.ok(Math.abs(back.top - before.top) <= 1, `top ${back.top}, before ${before.top}`);
  });

  await t.test("comments: the keyboard moves in the list, and Enter goes to the comment", async () => {
    await page.keyboard.press("ArrowUp");
    assert.equal(await page.evaluate(() => document.activeElement.textContent.startsWith("Anna")), true);
    await page.keyboard.press("Home");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await settle(600);
    assert.deepEqual(
      (await commentList()).map((c) => c.selected),
      [false, true, false, false],
    );
    assert.equal((await savedLocation()).pageNumber, 1);
    // The focus stays in the list.
    assert.equal(await page.evaluate(() => document.activeElement.closest("#pr-comments") !== null), true);
  });

  await t.test("comments: a click on an annotation on the page selects its comment", async () => {
    const selected = async () => (await commentList()).map((c) => c.selected);
    // The replies lie on the note of Anna, as in many documents. The viewer
    // hides their icons: the note is on top, and a click selects the thread.
    const note = page.locator('[data-annotation-id="1R"]');
    await note.scrollIntoViewIfNeeded();
    const box = await note.boundingBox();
    const top = await page.evaluate(
      ({ x, y }) => document.elementFromPoint(x, y).closest("[data-annotation-id]")?.dataset.annotationId,
      { x: box.x + box.width / 2, y: box.y + box.height / 2 },
    );
    assert.equal(top, "1R");
    assert.equal(await page.locator('[data-annotation-id="3R"]').isVisible(), false);
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    assert.deepEqual(await selected(), [true, false, false, false]);

    await page.locator('[data-annotation-id="4R"]').click();
    assert.deepEqual(await selected(), [false, true, false, false]);
  });

  await t.test("comments: a jump to a comment scrolls sideways only to show it", async () => {
    const container = ".pr-viewer-container:not(.pr-staging)";
    /** Sets scrollLeft and scrollTop. Returns scrollLeft. */
    const scrollTo = (left, top) =>
      page.$eval(
        container,
        (c, [left, top]) => {
          c.scrollLeft = left;
          c.scrollTop = top;
          return c.scrollLeft;
        },
        [left, top],
      );
    /** Where an element is, in the coordinates of the scrolled content, and whether it is in the width of the view. */
    const where = (selector) =>
      page.$eval(
        container,
        (c, selector) => {
          const box = c.getBoundingClientRect();
          const r = document.querySelector(selector).getBoundingClientRect();
          const left = r.left - box.left - c.clientLeft;
          return {
            left: left + c.scrollLeft,
            right: left + r.width + c.scrollLeft,
            inView: left >= -1 && left + r.width <= c.clientWidth + 1,
            fits: r.width <= c.clientWidth,
            scrollLeft: c.scrollLeft,
            maxScrollLeft: c.scrollWidth - c.clientWidth,
          };
        },
        selector,
      );
    const jumpTo = async (text) => {
      await page.locator(".pr-comment", { hasText: text }).click();
      await settle(500);
    };
    const carl = '.page[data-page-number="2"] [data-annotation-id="14R"]';
    const anna = '.page[data-page-number="1"] [data-annotation-id="1R"]';

    // Automatic zoom: the pages with comments fit in the width of the view.
    // The landscape page 3 is wider, so the view can scroll sideways.
    let page1 = await where('.page[data-page-number="1"]');
    assert.ok(page1.fits, "page 1 fits");
    assert.ok(page1.maxScrollLeft > 100, `the view scrolls sideways: ${page1.maxScrollLeft}`);
    await scrollTo(10, 0);
    await jumpTo("A note without a date");
    let note = await where(carl);
    assert.equal(note.scrollLeft, 10, "no scrolling sideways");
    assert.ok(note.inView);
    // A part of the page is out of view, and the comment too: the whole page comes into view.
    await scrollTo(page1.maxScrollLeft, 0);
    assert.equal((await where('.page[data-page-number="1"]')).inView, false);
    await jumpTo("Cite the 2019 paper");
    page1 = await where('.page[data-page-number="1"]');
    assert.ok(page1.inView, "page 1 is in view");
    assert.ok(Math.abs(page1.scrollLeft - page1.left) <= 1, `scrolled as little as shows the page: ${page1.scrollLeft}, page at ${page1.left}`);
    assert.ok((await where(anna)).inView);

    // 200 %: the page is wider than the view.
    await page.selectOption("#pr-scale", "2");
    await settle();
    await jumpTo("A note without a date");
    note = await where(carl);
    assert.ok(note.inView);
    // The comment is in view at the old position: it stays.
    const kept = await scrollTo(note.left - 200, 0);
    await jumpTo("A note without a date");
    note = await where(carl);
    assert.equal(note.scrollLeft, kept, "no scrolling sideways");
    assert.ok(note.inView);
    // The comment is to the left of the view: scrolled until it is in view,
    // with 36 PDF units (96 px at 200 %) of space at its left.
    await scrollTo(note.left + 300, 0);
    await jumpTo("A note without a date");
    note = await where(carl);
    assert.ok(note.inView);
    assert.ok(Math.abs(note.scrollLeft - (note.left - 96)) <= 2, `scrollLeft ${note.scrollLeft}, note at ${note.left}`);

    await page.selectOption("#pr-scale", "auto");
    await settle();
  });

  await t.test("comments: the setting moves the comments to the other sidebar", async () => {
    await page.click("#pr-comments-to-right");
    assert.deepEqual(await page.evaluate(() => window.__posted.at(-1)), { type: "moveComments", side: "right" });
    // The extension changes the setting and tells every viewer.
    await post({ type: "commentsLocation", side: "right" });
    // The left sidebar opened for the comments, and the document has no outline: it hides.
    assert.deepEqual(await commentSidebars(), {
      left: { hidden: true, title: "Contents", tabs: [], selected: null, controls: true },
      right: { hidden: false, title: "Comments4", tabs: [], selected: null, controls: true },
      comments: "pr-sidebar-right",
      commentsShown: true,
      moveButton: "left",
    });
    const area = () =>
      page.evaluate(() => {
        const box = document.getElementById("pr-viewer-area").getBoundingClientRect();
        return { left: box.left, right: box.right };
      });
    assert.deepEqual(await area(), { left: 0, right: 1000 });
    await page.click("#pr-sidebar-left-toggle");
    assert.deepEqual(await area(), { left: 280, right: 1000 });
    assert.equal(
      (await commentList()).filter((c) => c.selected).length,
      1,
      "the selection stays",
    );

    await page.click("#pr-sidebar-right-toggle");
    assert.equal((await commentSidebars()).right.hidden, true);
    await post({ type: "toggleComments" });
    assert.equal((await commentSidebars()).right.hidden, false);

    await page.click("#pr-comments-to-left");
    assert.deepEqual(await page.evaluate(() => window.__posted.at(-1)), { type: "moveComments", side: "left" });
    await post({ type: "commentsLocation", side: "left" });
    let s = await commentSidebars();
    assert.deepEqual([s.left.tabs, s.left.selected, s.right.hidden, s.right.controls], [["Contents", "Comments4"], "Comments4", true, false]);

    // Comments that are not on screen do not open the other sidebar, for
    // example in another viewer.
    await page.click("#pr-tab-contents");
    await post({ type: "commentsLocation", side: "right" });
    s = await commentSidebars();
    assert.deepEqual([s.left.hidden, s.left.title, s.right.hidden, s.right.controls], [false, "Contents", true, true]);
    await post({ type: "commentsLocation", side: "left" });
    s = await commentSidebars();
    assert.deepEqual([s.left.hidden, s.left.selected, s.right.controls], [false, "Contents", false]);
  });

  await t.test("comments: Toggle Comments shows and hides the comments", async () => {
    await page.click("#pr-tab-contents");
    await post({ type: "toggleComments" });
    let s = await commentSidebars();
    assert.deepEqual([s.left.hidden, s.left.selected], [false, "Comments4"], "the comments come to the front");
    await post({ type: "toggleComments" });
    s = await commentSidebars();
    assert.equal(s.left.hidden, true);
    await post({ type: "toggleComments" });
    s = await commentSidebars();
    assert.deepEqual([s.left.hidden, s.left.selected], [false, "Comments4"]);
  });

  await t.test("comments: a reload keeps the list and the selection", async () => {
    await page.locator(".pr-comment", { hasText: "Strikeout" }).click();
    await settle(600);
    const stop = await watchFrames();
    await load(pdfComments, true);
    await settle(600);
    const frames = await stop();
    assert.equal(frames.blank, 0, "no blank frame");
    const list = await commentList();
    assert.deepEqual(
      list.map((c) => c.selected),
      [false, false, true, false],
    );
    assert.deepEqual(
      list.map(({ selected, ...rest }) => rest),
      commentsPdfList.map(({ selected, ...rest }) => rest),
    );
  });

  await t.test("comments: a document without comments has no Comments tab", async () => {
    await load(pdfA, true);
    await page.waitForFunction(() => document.querySelector(".pr-toc-page")?.textContent !== "");
    const s = await commentSidebars();
    assert.deepEqual([s.left.hidden, s.left.title, s.left.tabs, s.commentsShown], [false, "Contents", [], false]);
    assert.equal(await page.evaluate(() => document.querySelectorAll("#pr-comments > .pr-comment").length), 0);
    await post({ type: "toggleComments" });
    await page.waitForFunction(() => !document.getElementById("pr-message").hidden);
    assert.match(await page.textContent("#pr-message"), /no comments/);
    assert.equal((await commentSidebars()).left.hidden, false, "the sidebar stays");
  });

  // ---------------------------------------------------------------- comment editing

  const writer = await loadCommentWriter();
  /** The part of the extension: the file and the edits of the webview. */
  const host = { edits: [], uids: 0 };
  /** Loads the file with the edits, as the extension does after each edit. `info`: other comment information. */
  const loadEdited = (reload = true, info = {}) => {
    const { bytes, ids } = writer.applyCommentEdits(new Uint8Array(pdfComments), host.edits);
    const uids = Object.fromEntries(Object.entries(ids).map(([uid, id]) => [id, uid]));
    return load(bytes, reload, { base: 1, uids, readOnly: null, ...info });
  };
  let editsSeen = 0;
  /** The next edit that the webview asks for. */
  const nextEdit = async () => {
    await page.waitForFunction((n) => window.__posted.filter((m) => m.type === "editComment").length > n, editsSeen, { timeout: 5000 });
    return page.evaluate((n) => window.__posted.filter((m) => m.type === "editComment")[n], editsSeen++);
  };
  /**
   * Answers an edit as the extension does: with `apply`, it adds the
   * edit (author Anna) and sends the changed file, then the answer.
   */
  const answer = async (message, apply) => {
    let uid = null;
    if (apply) {
      uid = `uid-${++host.uids}`;
      const { authors, ...request } = message.edit;
      host.edits.push({ ...request, uid, author: "Anna", date: "D:20261215120000Z" });
      await loadEdited();
    }
    await post({ type: "editResult", requestId: message.requestId, applied: apply, uid });
    return uid;
  };
  const textField = () => page.locator(".pr-comment-editor textarea");
  /** The card of the comment with this text. */
  const card = (text) => page.locator("#pr-comments > .pr-comment", { hasText: text });

  await t.test("comment editing: own comments are marked, and have buttons", async () => {
    await page.evaluate(() => sessionStorage.removeItem("__state"));
    await page.reload();
    await post({ type: "commentAuthor", author: "Anna" });
    await loadEdited(false);
    await page.waitForFunction(() => document.querySelectorAll("#pr-comments > .pr-comment").length === 4);
    const own = await page.$$eval("#pr-comments .pr-comment-head", (heads) =>
      heads.map((h) => `${h.querySelector(".pr-comment-author").textContent}${h.querySelector(".pr-comment-own") ? " (you)" : ""}`),
    );
    // The note of Anna with the replies of Bob and Anna, the highlight of Bob, the strikeout of Anna, the note of Carl.
    assert.deepEqual(own, ["Anna (you)", "Bob", "Anna (you)", "Bob", "Anna (you)", "Carl"]);
    assert.equal(await page.isDisabled("#pr-add-note"), false);
    // The buttons show on the selected comment.
    await card("Carl").click();
    assert.deepEqual(await card("Carl").locator(".pr-comment-action").evaluateAll((b) => b.map((e) => e.title)), ["Reply", "Edit (Double-Click)", "Delete"]);
    assert.equal(await card("Carl").locator(".pr-comment-action").first().isVisible(), true);
    assert.equal(await card("Cite the 2019").locator(".pr-comment-action").first().isVisible(), false);
  });

  await t.test("comment editing: a reply", async () => {
    await card("Carl").click();
    await card("Carl").locator('[data-action="reply"]').click();
    await textField().waitFor();
    assert.equal(await textField().evaluate((e) => e === document.activeElement), true, "the text field has the focus");
    await page.keyboard.type("Noted.");
    await page.keyboard.press("Control+Enter");
    const message = await nextEdit();
    assert.deepEqual(message.edit, { kind: "reply", target: { id: "14R" }, text: "Noted." });
    assert.equal(message.base, 1);
    assert.equal(await textField().evaluate((e) => e.readOnly), true, "read-only while the extension makes the edit");
    await answer(message, true);
    await page.waitForFunction(() => !document.querySelector(".pr-comment-editor"));
    const carl = (await commentList()).find((c) => c.author === "Carl");
    assert.deepEqual(carl.replies, ["Anna: Noted."]);
    assert.equal(carl.selected, true);
  });

  await t.test("comment editing: an edit that the extension does not make keeps the text field", async () => {
    await card("Rephrase").click();
    await card("Rephrase").locator('[data-action="edit"]').click();
    assert.equal(await textField().inputValue(), "Rephrase this sentence.");
    await textField().fill("Shorten this sentence.");
    await page.click(".pr-comment-editor .pr-button:not(.pr-button-secondary)");
    const message = await nextEdit();
    assert.deepEqual(message.edit, { kind: "edit", target: { id: "4R" }, text: "Shorten this sentence.", authors: ["Bob"] });
    // The user did not confirm the change of a comment of Bob.
    await answer(message, false);
    assert.equal(await textField().evaluate((e) => e.readOnly), false);
    assert.equal(await textField().inputValue(), "Shorten this sentence.");
    await page.keyboard.press("Escape");
    assert.equal(await page.locator(".pr-comment-editor").count(), 0);
    assert.equal((await commentList())[1].text, "Rephrase this sentence.");
  });

  await t.test("comment editing: the reply to a new comment names its uid, and delete names all authors", async () => {
    const reply = card("Carl").locator(".pr-comment-reply");
    await card("Carl").click();
    await reply.locator('[data-action="edit"]').click();
    await textField().fill("Noted, thanks.");
    await page.keyboard.press("Control+Enter");
    const edit = await nextEdit();
    assert.deepEqual(edit.edit, { kind: "edit", target: { uid: "uid-1" }, text: "Noted, thanks.", authors: ["Anna"] });
    await answer(edit, true);
    await page.waitForFunction(() => !document.querySelector(".pr-comment-editor"));
    assert.deepEqual((await commentList()).find((c) => c.author === "Carl").replies, ["Anna: Noted, thanks."]);

    await card("Cite the 2019").click();
    await card("Cite the 2019").locator('.pr-comment-head [data-action="delete"]').first().click();
    const deleted = await nextEdit();
    assert.deepEqual(deleted.edit, { kind: "delete", target: { id: "1R" }, authors: ["Anna", "Bob", "Anna"] });
    await answer(deleted, true);
    await page.waitForFunction(() => document.querySelectorAll("#pr-comments > .pr-comment").length === 3);
  });

  await t.test("comment editing: Add Note places a note where the user clicks", async () => {
    await page.click("#pr-add-note");
    assert.match(await page.textContent("#pr-message"), /Click on the page where the note goes/);
    // The drawn page, without the border of the page element.
    const pageBox = await page.locator('.page[data-page-number="1"] .canvasWrapper').boundingBox();
    await page.mouse.click(pageBox.x + pageBox.width / 2, pageBox.y + pageBox.height / 4);
    await textField().waitFor();
    assert.equal(await page.isHidden("#pr-message"), true);
    assert.equal(await page.locator(".pr-note-marker").count(), 1);
    assert.equal(await page.textContent(".pr-comment-draft .pr-comment-author"), "New note");
    await page.keyboard.type("A note in the middle.");
    await page.keyboard.press("Control+Enter");
    const message = await nextEdit();
    const { x, y, ...rest } = message.edit;
    assert.deepEqual(rest, { kind: "note", pageIndex: 0, text: "A note in the middle." });
    // The page is A4, 595.28 x 841.89 PDF units, and y counts from the bottom.
    assert.ok(Math.abs(x - 595.28 / 2) < 2 && Math.abs(y - (841.89 * 3) / 4) < 2, `the point of the click: ${x}, ${y}`);
    await answer(message, true);
    await page.waitForFunction(() => !document.querySelector(".pr-comment-draft"));
    assert.equal(await page.locator(".pr-note-marker").count(), 0);
    const list = await commentList();
    assert.deepEqual(
      list.filter((c) => c.selected).map((c) => c.text),
      ["A note in the middle."],
    );
  });

  await t.test("comment editing: the marker of a new note stays on the page after a reload", async () => {
    await page.click("#pr-add-note");
    const pageBox = await page.locator('.page[data-page-number="1"] .canvasWrapper').boundingBox();
    await page.mouse.click(pageBox.x + pageBox.width / 4, pageBox.y + pageBox.height / 2);
    await textField().waitFor();
    const before = await page.locator(".pr-note-marker").boundingBox();
    await loadEdited();
    assert.equal(await page.locator('.page[data-page-number="1"] .pr-note-marker').count(), 1);
    assert.deepEqual(await page.locator(".pr-note-marker").boundingBox(), before, "at the same place");
    await page.keyboard.press("Escape");
    assert.equal(await page.locator(".pr-note-marker").count(), 0);
  });

  await t.test("comment editing: selected text gets a highlight", async () => {
    // Select "This sentence is marked." in the text layer of page 1.
    const selected = await page.evaluate(() => {
      const layer = document.querySelector('.page[data-page-number="1"] .textLayer');
      const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const start = node.data.indexOf("This sentence is marked.");
        if (start >= 0) {
          const range = document.createRange();
          range.setStart(node, start);
          range.setEnd(node, start + "This sentence is marked.".length);
          getSelection().removeAllRanges();
          getSelection().addRange(range);
          return range.toString();
        }
      }
      return null;
    });
    assert.equal(selected, "This sentence is marked.");
    await page.evaluate(() => document.querySelector(".pr-viewer-container:not(.pr-staging)").dispatchEvent(new PointerEvent("pointerup", { bubbles: true })));
    await page.waitForSelector("#pr-markup-bar:not([hidden])");
    await page.click('#pr-markup-bar [data-markup="Highlight"]');
    const message = await nextEdit();
    assert.equal(message.edit.kind, "markup");
    assert.equal(message.edit.subtype, "Highlight");
    // One line, where the highlight of Bob is. The text layer of pdf.js places
    // the characters in a browser font, a few units away from the glyphs.
    const bob = [226.77, 651.97, 334.06, 651.97, 226.77, 640.01, 334.06, 640.01];
    assert.equal(message.edit.quadPoints.length, 8, "one line");
    assert.ok(
      message.edit.quadPoints.every((v, i) => Math.abs(v - bob[i]) < 5),
      `${message.edit.quadPoints} is near ${bob}`,
    );
    await answer(message, true);
    // pdf.js finds the text under the new highlight. The period is narrow, its center can be outside.
    await page.waitForFunction(() => document.querySelectorAll("#pr-comments > .pr-comment").length === 5);
    const marked = (await commentList()).filter((c) => c.marked?.startsWith("This sentence is marked"));
    assert.equal(marked.length, 2, "the highlight of Bob and the new one");
    assert.equal(await page.isHidden("#pr-markup-bar"), true);
  });

  await t.test("comment editing: Ctrl+Z in a text field stays in the text field", async () => {
    await card("Carl").click();
    await card("Carl").locator('.pr-comment-head [data-action="reply"]').first().click();
    await page.evaluate(() => {
      window.__keys = [];
      window.addEventListener("keydown", (e) => window.__keys.push(e.key));
    });
    await page.keyboard.type("x");
    await page.keyboard.press("Control+z");
    assert.deepEqual(await page.evaluate(() => window.__keys.filter((k) => k !== "Control")), ["x"], "VS Code does not get Ctrl+Z");
    await page.keyboard.press("Escape");
  });

  const editsPosted = () => page.evaluate(() => window.__posted.filter((m) => m.type === "editComment").length);

  await t.test("comment editing: Ctrl+S in a text field with nothing to send goes to VS Code", async () => {
    await page.evaluate(() => {
      window.__saveKeys = [];
      window.addEventListener("keydown", (e) => window.__saveKeys.push(e.key));
    });
    const keys = () => page.evaluate(() => window.__saveKeys.filter((k) => k !== "Control"));
    await card("Carl").click();
    await card("Carl").locator('.pr-comment-head [data-action="edit"]').first().click();
    await textField().waitFor();
    const before = await editsPosted();
    await page.keyboard.press("Control+s");
    assert.deepEqual(await keys(), ["s"], "VS Code gets the key and saves");
    assert.equal(await editsPosted(), before);
    // With a change: the webview sends the edit with the save, and keeps the key.
    await textField().fill("A note, saved.");
    await page.evaluate(() => (window.__saveKeys = []));
    await page.keyboard.press("Control+s");
    const message = await nextEdit();
    assert.equal(message.save, true);
    assert.deepEqual(message.edit, { kind: "edit", target: { id: "14R" }, text: "A note, saved.", authors: ["Carl"] });
    assert.deepEqual(await keys(), []);
    await answer(message, false);
    await page.keyboard.press("Escape");
  });

  await t.test("comment editing: Highlight and Comment marks the text on each page", async () => {
    await page.locator('.page[data-page-number="1"]').evaluate((e) => e.scrollIntoView({ block: "end" }));
    await page.waitForFunction(() => document.querySelector('.page[data-page-number="2"] .textLayer span'));
    // From the last text of page 1 to the first text of page 2.
    const selected = await page.evaluate(() => {
      const textOf = (n) => {
        const layer = document.querySelector(`.page[data-page-number="${n}"] .textLayer`);
        const nodes = [];
        const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (node.data.trim() && !node.parentElement.closest(".endOfContent")) {
            nodes.push(node);
          }
        }
        return nodes;
      };
      const start = textOf(1).at(-1);
      const end = textOf(2)[0];
      const range = document.createRange();
      range.setStart(start, 0);
      range.setEnd(end, end.data.length);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      return range.toString();
    });
    assert.ok(selected, "text is selected");
    await page.evaluate(() => document.querySelector(".pr-viewer-container:not(.pr-staging)").dispatchEvent(new PointerEvent("pointerup", { bubbles: true })));
    await page.waitForSelector("#pr-markup-bar:not([hidden])");
    await page.click('#pr-markup-bar [data-markup="Comment"]');
    await textField().waitFor();
    await page.keyboard.type("Across pages.");
    await page.keyboard.press("Control+Enter");
    const first = await nextEdit();
    assert.deepEqual([first.edit.kind, first.edit.subtype, first.edit.pageIndex, first.edit.text], ["markup", "Highlight", 0, "Across pages."]);
    await answer(first, true);
    const second = await nextEdit();
    assert.deepEqual([second.edit.kind, second.edit.subtype, second.edit.pageIndex, second.edit.text], ["markup", "Highlight", 1, ""]);
    await answer(second, true);
  });

  /**
   * A click on an empty part of page 1, near its bottom: at `fx` of its width,
   * `dy` above its lower edge. The bottom of the page is in view first.
   */
  const clickPage = async (fx = 0.95, dy = 20) => {
    await page.locator('.page[data-page-number="1"]').evaluate((e) => e.scrollIntoView({ block: "end" }));
    const box = await page.locator('.page[data-page-number="1"] .canvasWrapper').boundingBox();
    await page.mouse.click(box.x + box.width * fx, box.y + box.height - dy);
  };
  let agreed = null;
  /** Waits until the list has (or does not have) the comment of Anna that an earlier test deleted: it is in the rebuilt file. */
  const waitForRebuilt = (shown) =>
    page.waitForFunction(
      (shown) => [...document.querySelectorAll("#pr-comments > .pr-comment")].some((e) => e.textContent.includes("Cite the 2019")) === shown,
      shown,
      { timeout: 5000 },
    );

  await t.test("comment editing: a click outside the text field sends its text", async () => {
    await card("Carl").click();
    await card("Carl").locator('.pr-comment-head [data-action="reply"]').first().click();
    await page.keyboard.type("Agreed.");
    // A click on another comment: the reply goes out, and the other comment is selected.
    await card("Rephrase").click();
    const message = await nextEdit();
    assert.deepEqual(message.edit, { kind: "reply", target: { id: "14R" }, text: "Agreed." });
    agreed = await answer(message, true);
    await page.waitForFunction(() => !document.querySelector(".pr-comment-editor"));
    const list = await commentList();
    assert.deepEqual(list.find((c) => c.author === "Carl").replies, ["Anna: Noted, thanks.", "Anna: Agreed."]);
    assert.deepEqual(
      list.filter((c) => c.selected).map((c) => c.text),
      ["Rephrase this sentence."],
    );
  });

  await t.test("comment editing: a click outside closes a text field with nothing to send", async () => {
    const before = await editsPosted();
    // An unchanged comment.
    await card("Carl").click();
    await card("Carl").locator('.pr-comment-head [data-action="edit"]').first().click();
    await textField().waitFor();
    await clickPage();
    await page.waitForFunction(() => !document.querySelector(".pr-comment-editor"));
    // An empty reply.
    await card("Carl").click();
    await card("Carl").locator('.pr-comment-head [data-action="reply"]').first().click();
    await textField().waitFor();
    await clickPage();
    await page.waitForFunction(() => !document.querySelector(".pr-comment-editor"));
    // A new note without text.
    await page.click("#pr-add-note");
    await clickPage(0.5, 80);
    await textField().waitFor();
    await clickPage();
    await page.waitForFunction(() => !document.querySelector(".pr-comment-draft"));
    assert.equal(await page.locator(".pr-note-marker").count(), 0);
    assert.equal(await editsPosted(), before, "no edit");
  });

  await t.test("comment editing: a double click on a comment opens its text field", async () => {
    // A reply.
    await card("Carl").locator(".pr-comment-reply", { hasText: "Agreed." }).locator(".pr-comment-text").dblclick();
    await textField().waitFor();
    assert.equal(await textField().inputValue(), "Agreed.");
    assert.equal(await page.evaluate(() => getSelection().isCollapsed), true, "no word is selected");
    await textField().fill("Agreed!");
    await page.keyboard.press("Control+Enter");
    const message = await nextEdit();
    assert.deepEqual(message.edit, { kind: "edit", target: { uid: agreed }, text: "Agreed!", authors: ["Anna"] });
    await answer(message, true);
    await page.waitForFunction(() => !document.querySelector(".pr-comment-editor"));
    // The comment of the thread, on its heading.
    await card("Carl").locator(":scope > .pr-comment-head .pr-comment-author").dblclick();
    assert.equal(await textField().inputValue(), "A note without a date.");
    // From the unchanged text field to the one of another comment.
    await card("Carl").locator(".pr-comment-reply", { hasText: "Agreed!" }).locator(".pr-comment-text").dblclick();
    await page.waitForFunction(() => document.querySelector(".pr-comment-editor textarea")?.value === "Agreed!");
    assert.equal(await page.locator(".pr-comment-editor").count(), 1);
    await page.keyboard.press("Escape");
    assert.equal(await page.locator(".pr-comment-editor").count(), 0);
  });

  await t.test("comment editing: a new note waits until the one before it is made", async () => {
    await page.click("#pr-add-note");
    await clickPage(0.3, 80);
    await textField().waitFor();
    await page.keyboard.type("First note.");
    // The click on Add Note sends the first note. The extension has not answered yet.
    await page.click("#pr-add-note");
    const message = await nextEdit();
    await clickPage(0.6, 80);
    assert.equal(await page.locator(".pr-note-marker").count(), 1, "the marker of the first note stays");
    assert.equal(await textField().inputValue(), "First note.");
    await answer(message, true);
    await page.waitForFunction(() => !document.querySelector(".pr-comment-draft"));
    assert.equal(await page.locator(".pr-note-marker").count(), 0);
    // The click that did not place the second note: the next click places it.
    assert.equal(await page.getAttribute("#pr-add-note", "aria-pressed"), "true");
    await clickPage(0.6, 80);
    await textField().waitFor();
    assert.equal(await page.locator(".pr-note-marker").count(), 1);
    await page.keyboard.press("Escape");
    assert.equal(await page.locator(".pr-note-marker").count(), 0);
  });

  await t.test("comment editing: Highlight and Comment keeps the selection if another text field stays open", async () => {
    await card("Carl").click();
    await card("Carl").locator('.pr-comment-head [data-action="edit"]').first().click();
    await textField().fill("Sent by the click on Comment.");
    await page.evaluate(() => {
      const layer = document.querySelector('.page[data-page-number="1"] .textLayer');
      const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const start = node.data.indexOf("This sentence is marked.");
        if (start >= 0) {
          const range = document.createRange();
          range.setStart(node, start);
          range.setEnd(node, start + "This sentence is marked.".length);
          node.parentElement.scrollIntoView({ block: "center" });
          getSelection().removeAllRanges();
          getSelection().addRange(range);
          return;
        }
      }
    });
    await page.evaluate(() => document.querySelector(".pr-viewer-container:not(.pr-staging)").dispatchEvent(new PointerEvent("pointerup", { bubbles: true })));
    await page.waitForSelector("#pr-markup-bar:not([hidden])");
    // The click sends the change of the comment; the extension has not answered yet.
    await page.click('#pr-markup-bar [data-markup="Comment"]');
    const message = await nextEdit();
    assert.equal(message.edit.kind, "edit");
    assert.equal(await page.locator(".pr-comment-draft").count(), 0);
    assert.equal(await page.evaluate(() => getSelection().toString()), "This sentence is marked.");
    await answer(message, false);
    await page.keyboard.press("Escape");
    await page.evaluate(() => getSelection().removeAllRanges());
  });

  await t.test("comment editing: a text field stays with its comment in a new build", async () => {
    const rebuilt = readFileSync(join(fixtures, "comments-classic.pdf"));
    await card("Carl").click();
    await card("Carl").locator('.pr-comment-head [data-action="edit"]').first().click();
    await textField().fill("Changed during the build.");
    // In the new build, the note of Carl is 15R, and 14R is a strikeout of Anna.
    await load(rebuilt, true, { base: 2, uids: {}, readOnly: null });
    await waitForRebuilt(true);
    assert.equal(await card("Carl").locator(".pr-comment-editor textarea").inputValue(), "Changed during the build.");
    await page.keyboard.press("Control+Enter");
    const message = await nextEdit();
    assert.deepEqual(message.edit, { kind: "edit", target: { id: "15R" }, text: "Changed during the build.", authors: ["Carl"] });
    assert.equal(message.base, 2);
    await answer(message, false);
    await page.keyboard.press("Escape");
    await loadEdited();
    await waitForRebuilt(false);
  });

  await t.test("comment editing: a text field waits for the list that shows its edit", async () => {
    await card("Rephrase").click();
    await card("Rephrase").locator('[data-action="edit"]').first().click();
    await textField().fill("Rephrase it later.");
    await page.keyboard.press("Control+Enter");
    const message = await nextEdit();
    // The extension makes the edit, and the changed file comes late, for example after a long read.
    const uid = `uid-${++host.uids}`;
    const { authors, ...request } = message.edit;
    host.edits.push({ ...request, uid, author: "Anna", date: "D:20261215120000Z" });
    await post({ type: "editResult", requestId: message.requestId, applied: true, uid });
    await page.waitForTimeout(3500);
    assert.equal(await textField().inputValue(), "Rephrase it later.", "the list would show the old text");
    await loadEdited();
    await page.waitForFunction(() => !document.querySelector(".pr-comment-editor"));
    assert.equal(await card("Rephrase it later.").count(), 1);
  });

  await t.test("comment editing: typed text stays while the file takes no comments", async () => {
    await card("Carl").click();
    await card("Carl").locator('.pr-comment-head [data-action="reply"]').first().click();
    await page.keyboard.type("Typed during the build.");
    await loadEdited(true, { readOnly: "The file cannot be read." });
    await page.waitForFunction(() => document.getElementById("pr-add-note").disabled);
    assert.equal(await textField().inputValue(), "Typed during the build.");
    assert.equal(await page.isDisabled(".pr-comment-editor .pr-button:not(.pr-button-secondary)"), true, "it cannot be sent");
    await page.keyboard.type(" More.");
    const before = await editsPosted();
    await page.keyboard.press("Control+Enter");
    await clickPage();
    assert.equal(await editsPosted(), before, "no edit");
    assert.equal(await textField().inputValue(), "Typed during the build. More.", "the text field stays");

    await loadEdited();
    await page.waitForFunction(() => !document.getElementById("pr-add-note").disabled);
    await textField().focus();
    await page.keyboard.press("Control+Enter");
    const message = await nextEdit();
    assert.deepEqual(message.edit, { kind: "reply", target: { id: "14R" }, text: "Typed during the build. More." });
    await answer(message, false);
    await page.keyboard.press("Escape");
    assert.equal(await page.locator(".pr-comment-editor").count(), 0);
  });

  await t.test("comment editing: an annotation whose subtype is the name of an object property is not a comment", async () => {
    const rebuilt = readFileSync(join(fixtures, "comments-classic.pdf"));
    // The same length: the offsets of the objects stay.
    const patched = Buffer.from(rebuilt.toString("latin1").replace("/Subtype /StrikeOut", "/Subtype /toString "), "latin1");
    await load(rebuilt, true, { base: 2, uids: {}, readOnly: null });
    await waitForRebuilt(true);
    const count = (await commentList()).length;
    await load(patched, true, { base: 3, uids: {}, readOnly: null });
    await page.waitForFunction((count) => document.querySelectorAll("#pr-comments > .pr-comment").length === count - 1, count, { timeout: 5000 });
    const list = await commentList();
    assert.ok(list.every((c) => !/function|native code/.test(JSON.stringify(c))));
    await loadEdited();
    await waitForRebuilt(false);
  });

  await t.test("comment editing: a document that takes no comments has no buttons", async () => {
    const { bytes } = writer.applyCommentEdits(new Uint8Array(pdfComments), host.edits);
    await load(bytes, true, { base: 2, uids: {}, readOnly: "PDF Live cannot write comments into an encrypted PDF." });
    await page.waitForFunction(() => document.getElementById("pr-add-note").disabled);
    assert.match(await page.getAttribute("#pr-add-note", "title"), /encrypted/);
    assert.equal(await page.locator(".pr-comment-action").count(), 0);
    await card("Carl").locator(".pr-comment-text").first().dblclick();
    assert.equal(await page.locator(".pr-comment-editor").count(), 0, "a double click opens no text field");
  });

  // The Sidebar class, in the HTML and CSS of the webview, with panels of the test.
  const sidebarPage = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  sidebarPage.on("console", (msg) => {
    if (msg.type() === "error" || /Content Security Policy/i.test(msg.text())) {
      problems.push(`sidebar page: console.${msg.type()}: ${msg.text()}`);
    }
  });
  sidebarPage.on("pageerror", (error) => problems.push(`sidebar page: pageerror: ${error.message}`));

  /**
   * Opens the sidebar page and makes both sidebars. `panels`: the IDs of the
   * panels on each side. Panel "a" has the title "A" and the name "Panel A".
   * `states`: the saved state of each side. `empty`: panels without content,
   * `unavailable`: panels without a tab, `badges`: badge by panel. The test
   * can change the last three in window.__panelState.
   */
  async function openSidebars({ panels, states = {}, empty = [], unavailable = [], badges = {} }) {
    await sidebarPage.goto(`${pageUrl}sidebar`);
    await sidebarPage.evaluate(
      ({ panels, states, empty, unavailable, badges }) => {
        const { Sidebar, sidebarElements } = window.PdfLiveSidebar;
        // The TOC that the HTML puts into the left sidebar.
        document.getElementById("pr-outline").remove();
        document.getElementById("pr-outline-actions").remove();
        window.__shown = [];
        window.__panelState = { empty, unavailable, badges };
        const sidebars = {};
        for (const side of ["left", "right"]) {
          const other = side === "left" ? "right" : "left";
          sidebars[side] = new Sidebar(side, sidebarElements(side), states[side], {
            changed: () => {},
            otherWidth: () => sidebars[other].occupiedWidth,
          });
        }
        window.__panels = {};
        for (const [side, ids] of Object.entries(panels)) {
          for (const id of ids) {
            const element = document.createElement("div");
            element.style.cssText = "flex: 1 1 auto; overflow: auto";
            element.innerHTML = `<div style="height: 3000px">${id}</div>`;
            const actions = document.createElement("div");
            actions.className = "pr-panel-actions";
            actions.innerHTML = `<button class="pr-icon-button">${id}</button>`;
            const panel = {
              id,
              title: id.toUpperCase(),
              name: `Panel ${id.toUpperCase()}`,
              element,
              actions,
              isEmpty: () => window.__panelState.empty.includes(id),
              available: () => !window.__panelState.unavailable.includes(id),
              badge: () => window.__panelState.badges[id] ?? null,
              shown: () => window.__shown.push(id),
            };
            window.__panels[id] = panel;
            sidebars[side].add(panel);
          }
        }
        window.__sidebars = sidebars;
        // The panels that the sidebars show at the start are not part of the tests.
        window.__shown = [];
      },
      { panels, states, empty, unavailable, badges },
    );
  }

  /** What the sidebar page shows. A tab with "*" is the selected tab. */
  const sidebarSnapshot = () =>
    sidebarPage.evaluate(() => {
      const visible = (elements) => [...elements].filter((e) => e.checkVisibility());
      const side = (name) => {
        const sidebar = document.getElementById(`pr-sidebar-${name}`);
        const toggle = document.getElementById(`pr-sidebar-${name}-toggle`);
        return {
          visible: sidebar.checkVisibility(),
          width: sidebar.checkVisibility() ? sidebar.getBoundingClientRect().width : 0,
          toggle: toggle.checkVisibility() ? { title: toggle.title, pressed: toggle.getAttribute("aria-pressed") } : null,
          title: sidebar.querySelector(".pr-sidebar-title")?.textContent ?? null,
          tabs: [...sidebar.querySelectorAll('[role="tab"]')].map(
            (tab) => tab.textContent + (tab.getAttribute("aria-selected") === "true" ? "*" : ""),
          ),
          panels: visible(sidebar.querySelectorAll(".pr-panel")).map((panel) => panel.id),
          actions: visible(sidebar.querySelectorAll(".pr-panel-actions")).map((actions) => actions.textContent),
        };
      };
      const area = document.getElementById("pr-viewer-area").getBoundingClientRect();
      const focused = document.activeElement;
      return {
        left: side("left"),
        right: side("right"),
        area: { left: area.left, right: area.right },
        shown: window.__shown,
        focusedTab: focused?.getAttribute("role") === "tab" ? focused.textContent : null,
      };
    });
  const sidebarState = (side) => sidebarPage.evaluate((side) => window.__sidebars[side].getState(), side);
  /** Drags the resizer of `side` to the x coordinate `x`. */
  async function dragResizer(side, x) {
    const box = await sidebarPage.locator(`#pr-resizer-${side}`).boundingBox();
    const y = box.y + box.height / 2;
    await sidebarPage.mouse.move(box.x + box.width / 2, y);
    await sidebarPage.mouse.down();
    await sidebarPage.mouse.move(x, y, { steps: 5 });
    await sidebarPage.mouse.up();
  }

  await t.test("sidebar: one panel shows its title, without tabs", async () => {
    await openSidebars({ panels: { left: ["a"] } });
    const s = await sidebarSnapshot();
    assert.deepEqual(s.left, {
      visible: true,
      width: 280,
      toggle: { title: "Toggle Panel A", pressed: "true" },
      title: "A",
      tabs: [],
      panels: ["pr-panel-a"],
      actions: ["a"],
    });
    assert.deepEqual(s.right, { visible: false, width: 0, toggle: null, title: null, tabs: [], panels: [], actions: [] });
    assert.deepEqual(s.area, { left: 280, right: 1280 });
  });

  await t.test("sidebar: two panels on the right get a tab each", async () => {
    await openSidebars({ panels: { right: ["a", "b"] } });
    let s = await sidebarSnapshot();
    assert.deepEqual(s.right, {
      visible: true,
      width: 280,
      toggle: { title: "Toggle Right Sidebar", pressed: "true" },
      title: null,
      tabs: ["A*", "B"],
      panels: ["pr-panel-a"],
      actions: ["a"],
    });
    assert.equal(s.left.visible, false);
    assert.equal(s.left.toggle, null, "no panel on the left: no toolbar button");
    assert.deepEqual(s.area, { left: 0, right: 1000 });
    const aria = await sidebarPage.evaluate(() => {
      const tab = document.getElementById("pr-tab-a");
      const panel = document.getElementById(tab.getAttribute("aria-controls"));
      return {
        role: panel.getAttribute("role"),
        labelledBy: panel.getAttribute("aria-labelledby"),
        tabIndex: [...document.querySelectorAll('[role="tab"]')].map((t) => t.tabIndex),
      };
    });
    assert.deepEqual(aria, { role: "tabpanel", labelledBy: "pr-tab-a", tabIndex: [0, -1] });

    await sidebarPage.click("#pr-tab-b");
    s = await sidebarSnapshot();
    assert.deepEqual(s.right.tabs, ["A", "B*"]);
    assert.deepEqual(s.right.panels, ["pr-panel-b"]);
    assert.deepEqual(s.right.actions, ["b"]);
    assert.deepEqual(s.shown, ["b"]);
    assert.equal((await sidebarState("right")).active, "b");

    for (const [key, tab] of [
      ["ArrowRight", "A"],
      ["ArrowLeft", "B"],
      ["Home", "A"],
      ["End", "B"],
    ]) {
      await sidebarPage.keyboard.press(key);
      s = await sidebarSnapshot();
      assert.ok(s.right.tabs.includes(`${tab}*`), `${key}: tab ${tab} is selected`);
      assert.equal(s.focusedTab, tab, `${key}: tab ${tab} has the focus`);
    }
  });

  await t.test("sidebar: the right sidebar is resized at its left edge", async () => {
    await openSidebars({ panels: { right: ["a"] } });
    await dragResizer("right", 900);
    const s = await sidebarSnapshot();
    assert.equal(s.right.width, 380);
    assert.deepEqual(s.area, { left: 0, right: 900 });
    assert.equal((await sidebarState("right")).width, 380);
    await sidebarPage.dblclick("#pr-resizer-right");
    assert.equal((await sidebarSnapshot()).right.width, 280, "a double click gives the default width");
  });

  await t.test("sidebar: both sidebars together take at most 70 % of the window", async () => {
    const max = Math.floor(1280 * 0.7);
    await openSidebars({ panels: { left: ["a"], right: ["b"] } });
    await dragResizer("left", 1200);
    let s = await sidebarSnapshot();
    assert.equal(s.left.width + s.right.width, max);
    await sidebarPage.click("#pr-sidebar-right-toggle");
    await dragResizer("left", 1200);
    s = await sidebarSnapshot();
    assert.equal(s.left.width, max, "the hidden sidebar takes no space");
  });

  await t.test("sidebar: the toolbar button shows and hides a sidebar, togglePanel a panel", async () => {
    await openSidebars({ panels: { right: ["a", "b"] } });
    await sidebarPage.click("#pr-sidebar-right-toggle");
    let s = await sidebarSnapshot();
    assert.equal(s.right.visible, false);
    assert.equal(s.right.toggle.pressed, "false");
    assert.deepEqual(s.area, { left: 0, right: 1280 });
    assert.equal((await sidebarState("right")).visible, false);
    await sidebarPage.click("#pr-sidebar-right-toggle");
    s = await sidebarSnapshot();
    assert.equal(s.right.visible, true);
    assert.deepEqual(s.shown, ["a"], "the active panel is told that it is on screen again");

    const togglePanel = (id) => sidebarPage.evaluate((id) => window.__sidebars.right.togglePanel(window.__panels[id]), id);
    await togglePanel("b");
    s = await sidebarSnapshot();
    assert.deepEqual([s.right.visible, s.right.tabs], [true, ["A", "B*"]], "another panel becomes the active one");
    await togglePanel("b");
    assert.equal((await sidebarSnapshot()).right.visible, false, "the active panel: the sidebar hides");
    await togglePanel("a");
    s = await sidebarSnapshot();
    assert.deepEqual([s.right.visible, s.right.tabs], [true, ["A*", "B"]], "the sidebar shows again, with the panel");
    assert.deepEqual(s.shown, ["a", "b", "a"]);
  });

  await t.test("sidebar: the saved state gives visibility, width and the active panel", async () => {
    await openSidebars({ panels: { right: ["a", "b"] }, states: { right: { visible: false, width: 333, active: "b" } } });
    let s = await sidebarSnapshot();
    assert.equal(s.right.visible, false);
    assert.deepEqual(s.area, { left: 0, right: 1280 });
    await sidebarPage.click("#pr-sidebar-right-toggle");
    s = await sidebarSnapshot();
    assert.equal(s.right.width, 333);
    assert.deepEqual(s.right.tabs, ["A", "B*"]);
    assert.deepEqual(s.shown, ["b"]);
  });

  await t.test("sidebar: a sidebar without content hides, unless the user has shown it", async () => {
    await openSidebars({ panels: { left: ["a"] }, empty: ["a"] });
    await sidebarPage.evaluate(() => window.__sidebars.left.hideIfEmpty());
    const s = await sidebarSnapshot();
    assert.equal(s.left.visible, false);
    assert.equal(s.left.toggle.pressed, "false");
    assert.equal((await sidebarState("left")).visible, undefined, "the saved state does not change");

    await openSidebars({ panels: { left: ["a"] }, empty: ["a"], states: { left: { visible: true } } });
    await sidebarPage.evaluate(() => window.__sidebars.left.hideIfEmpty());
    assert.equal((await sidebarSnapshot()).left.visible, true);
  });

  await t.test("sidebar: content that comes later shows the hidden sidebar with that panel", async () => {
    await openSidebars({ panels: { left: ["a", "b"] }, empty: ["a"], unavailable: ["b"] });
    await sidebarPage.evaluate(() => window.__sidebars.left.hideIfEmpty());
    assert.equal((await sidebarSnapshot()).left.visible, false);
    await sidebarPage.evaluate(() => {
      window.__panelState.unavailable = [];
      window.__sidebars.left.refresh();
      window.__sidebars.left.revealIfContent();
    });
    const s = await sidebarSnapshot();
    assert.equal(s.left.visible, true);
    assert.deepEqual(s.left.tabs, ["A", "B*"], "the panel with content, not the empty one");
    assert.deepEqual(s.shown, ["b"]);

    // Not a sidebar that the user has hidden.
    await openSidebars({ panels: { left: ["a", "b"] }, empty: ["a"], unavailable: ["b"], states: { left: { visible: false } } });
    await sidebarPage.evaluate(() => {
      window.__panelState.unavailable = [];
      window.__sidebars.left.refresh();
      window.__sidebars.left.revealIfContent();
    });
    assert.equal((await sidebarSnapshot()).left.visible, false);
  });

  await t.test("sidebar: a panel that is not available has no tab, and a badge follows the title", async () => {
    await openSidebars({ panels: { right: ["a", "b"] }, unavailable: ["b"], badges: { b: "3" } });
    let s = await sidebarSnapshot();
    assert.deepEqual([s.right.title, s.right.tabs, s.right.panels], ["A", [], ["pr-panel-a"]]);
    assert.equal(s.right.toggle.title, "Toggle Panel A");

    await sidebarPage.evaluate(() => {
      window.__panelState.unavailable = [];
      window.__sidebars.right.refresh();
    });
    s = await sidebarSnapshot();
    assert.deepEqual(s.right.tabs, ["A*", "B3"]);
    assert.equal(await sidebarPage.textContent("#pr-tab-b .pr-badge"), "3");

    // The active panel goes away: the sidebar shows the other one. It comes
    // back: the sidebar shows it again.
    await sidebarPage.click("#pr-tab-b");
    await sidebarPage.evaluate(() => {
      window.__panelState.unavailable = ["b"];
      window.__sidebars.right.refresh();
    });
    s = await sidebarSnapshot();
    assert.deepEqual([s.right.title, s.right.panels], ["A", ["pr-panel-a"]]);
    await sidebarPage.evaluate(() => {
      window.__panelState.unavailable = [];
      window.__sidebars.right.refresh();
    });
    assert.deepEqual((await sidebarSnapshot()).right.tabs, ["A", "B3*"]);

    // No panel available: no sidebar, no toolbar button.
    await sidebarPage.evaluate(() => {
      window.__panelState.unavailable = ["a", "b"];
      window.__sidebars.right.refresh();
    });
    s = await sidebarSnapshot();
    assert.deepEqual([s.right.visible, s.right.toggle, s.area.right], [false, null, 1280]);
  });

  await t.test("sidebar: a panel moves to the other sidebar", async () => {
    await openSidebars({ panels: { left: ["a", "b"] } });
    await sidebarPage.click("#pr-tab-b");
    await sidebarPage.evaluate(() => {
      window.__sidebars.left.remove(window.__panels.b);
      window.__sidebars.right.add(window.__panels.b);
    });
    const s = await sidebarSnapshot();
    assert.deepEqual([s.left.title, s.left.tabs, s.left.panels, s.left.actions], ["A", [], ["pr-panel-a"], ["a"]]);
    assert.deepEqual([s.right.title, s.right.panels, s.right.actions], ["B", ["pr-panel-b"], ["b"]]);
    assert.deepEqual(s.area, { left: 280, right: 1000 });
    assert.equal((await sidebarState("left")).active, "a");
  });

  await t.test("no errors in the console", () => {
    assert.deepEqual(problems, []);
    assert.deepEqual(printProblems, []);
  });

  await page.screenshot({ path: join(root, "test", "screenshot.png") });
});
