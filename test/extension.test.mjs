// Test of the extension host side (file watching, reload rules) with a
// stand-in for the "vscode" module. Real files in a temporary folder.
//
//   ./test/make-fixtures.sh && node --test test/extension.test.mjs

import * as esbuild from "esbuild";
import assert from "node:assert/strict";
import { request } from "node:http";
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pdfA = readFileSync(join(root, "test", "fixtures", "doc-a.pdf"));
const pdfB = readFileSync(join(root, "test", "fixtures", "doc-b.pdf"));
const RELOAD_DELAY = 50;

// ------------------------------------------------------------ fake "vscode"

class EventEmitter {
  listeners = new Set();
  event = (listener) => {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  };
  fire(value) {
    for (const listener of [...this.listeners]) {
      listener(value);
    }
  }
  dispose() {
    this.listeners.clear();
  }
}

class Uri {
  constructor(path) {
    this.scheme = "file";
    this.path = path;
    this.fragment = "";
  }
  static file(path) {
    return new Uri(path);
  }
  static joinPath(base, ...parts) {
    let path = base.path;
    for (const part of parts) {
      path = part === ".." ? dirname(path) : join(path, part);
    }
    return new Uri(path);
  }
  static parse(text) {
    const uri = new Uri(text.replace(/^[a-z]+:/, ""));
    uri.scheme = text.split(":")[0];
    uri.text = text;
    return uri;
  }
  with({ fragment }) {
    const uri = new Uri(this.path);
    uri.scheme = this.scheme;
    uri.fragment = fragment ?? this.fragment;
    return uri;
  }
  get fsPath() {
    return this.path;
  }
  toString() {
    return this.text ?? `${this.scheme}://${this.path}${this.fragment ? `#${this.fragment}` : ""}`;
  }
}

class FileSystemError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const watchers = [];
const vscode = {
  EventEmitter,
  Uri,
  FileSystemError,
  RelativePattern: class {
    constructor(base, pattern) {
      this.base = base;
      this.pattern = pattern;
    }
  },
  workspace: {
    createFileSystemWatcher(pattern) {
      const w = { pattern, change: new EventEmitter(), create: new EventEmitter(), delete: new EventEmitter() };
      w.onDidChange = w.change.event;
      w.onDidCreate = w.create.event;
      w.onDidDelete = w.delete.event;
      w.dispose = () => watchers.splice(watchers.indexOf(w), 1);
      watchers.push(w);
      return w;
    },
    fs: {
      async stat(uri) {
        try {
          const s = statSync(uri.fsPath);
          return { type: 1, ctime: s.ctimeMs, mtime: s.mtimeMs, size: s.size };
        } catch {
          throw new FileSystemError("FileNotFound");
        }
      },
      async readFile(uri) {
        try {
          return new Uint8Array(readFileSync(uri.fsPath));
        } catch {
          throw new FileSystemError("FileNotFound");
        }
      },
    },
    getConfiguration: () => ({ get: (key, fallback) => (key === "reloadDelay" ? RELOAD_DELAY : fallback) }),
  },
  TabInputCustom: class {
    constructor(uri, viewType) {
      this.uri = uri;
      this.viewType = viewType;
    }
  },
  window: {
    tabGroups: { all: [] },
    statusMessages: [],
    errors: [],
    setStatusBarMessage(text) {
      vscode.window.statusMessages.push(text);
      return { dispose() {} };
    },
    async showErrorMessage(text) {
      vscode.window.errors.push(text);
    },
  },
  env: {
    opened: [],
    async asExternalUri(uri) {
      return uri;
    },
    async openExternal(uri) {
      vscode.env.opened.push(uri.toString());
      return true;
    },
  },
  commands: {
    calls: [],
    /** Stand-ins for VS Code commands, by command ID. */
    handlers: new Map(),
    async executeCommand(id, ...args) {
      vscode.commands.calls.push([id, ...args]);
      return vscode.commands.handlers.get(id)?.(...args);
    },
  },
};

async function loadModule() {
  const result = await esbuild.build({
    stdin: {
      contents: 'export { PdfEditorProvider } from "./src/pdfEditorProvider"; export { PrintServer, inlineDisposition } from "./src/printServer";',
      resolveDir: root,
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    format: "cjs",
    external: ["vscode"],
    write: false,
  });
  const module = { exports: {} };
  const require = (id) => (id === "vscode" ? vscode : requireBuiltin(id));
  new Function("require", "module", "exports", result.outputFiles[0].text)(require, module, module.exports);
  return module.exports;
}

function requireBuiltin(id) {
  if (id.startsWith("node:")) {
    return globalThis.process.getBuiltinModule(id);
  }
  throw new Error(`unexpected require(${id})`);
}

function createPanel({ viewColumn = 1, active = true } = {}) {
  const viewState = new EventEmitter();
  const disposed = new EventEmitter();
  const received = new EventEmitter();
  const panel = {
    visible: true,
    active,
    viewColumn,
    disposed: false,
    /** Arguments of the calls of reveal(). */
    revealed: [],
    webview: {
      options: {},
      html: "",
      cspSource: "https://resource.test",
      asWebviewUri: (uri) => ({ toString: () => `https://resource.test${uri.path}` }),
      posted: [],
      async postMessage(message) {
        panel.webview.posted.push(message);
        return true;
      },
      onDidReceiveMessage: received.event,
    },
    onDidChangeViewState: viewState.event,
    onDidDispose: disposed.event,
    receive: (message) => received.fire(message),
    setVisible(visible) {
      panel.visible = visible;
      viewState.fire({ webviewPanel: panel });
    },
    reveal(column, preserveFocus) {
      panel.revealed.push({ column, preserveFocus });
    },
    dispose() {
      if (!panel.disposed) {
        panel.disposed = true;
        disposed.fire();
      }
    },
  };
  return panel;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** GET without the normalization of fetch(), so that "../" reaches the server. */
function rawGet(url, path) {
  const { hostname, port } = new URL(url);
  return new Promise((resolve, reject) => {
    request({ hostname, port, path, method: "GET" }, (response) => {
      response.resume();
      resolve(response.statusCode);
    })
      .on("error", reject)
      .end();
  });
}

async function waitFor(predicate, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = predicate();
    if (value) {
      return value;
    }
    await sleep(10);
  }
  assert.fail(`timeout: ${what}`);
}

// ------------------------------------------------------------ tests

test("extension host", async (t) => {
  const { PdfEditorProvider, PrintServer } = await loadModule();
  const folder = mkdtempSync(join(tmpdir(), "pdf-live-test-"));
  const file = join(folder, "doc [1].pdf");
  writeFileSync(file, pdfA);
  const uri = Uri.file(file);

  const printServer = new PrintServer(join(root, "dist", "webview"));
  const provider = new PdfEditorProvider(Uri.file(root), printServer);
  const document = provider.openCustomDocument(uri);
  const panel = createPanel();
  provider.resolveCustomEditor(document, panel);
  const posted = panel.webview.posted;
  const loads = () => posted.filter((m) => m.type === "load");
  const lastLoad = () => loads().at(-1);
  const fireWatcher = (kind, path = file) => watchers[0][kind].fire(Uri.file(path));
  /** Acknowledges the last load like the webview does. */
  const ack = () => panel.receive({ type: "loaded", id: lastLoad().id });

  t.after(() => {
    panel.dispose();
    document.dispose();
    printServer.dispose();
    rmSync(folder, { recursive: true, force: true });
  });

  await t.test("the page has a CSP with a nonce and the config", () => {
    const html = panel.webview.html;
    assert.match(html, /Content-Security-Policy/);
    const nonce = html.match(/script-src 'nonce-([0-9a-f]{32})'/)[1];
    assert.match(html, new RegExp(`<script nonce="${nonce}" type="module"`));
    assert.match(html, /"workerUrl":"https:\/\/resource\.test[^"]*pdf\.worker\.min\.mjs"/);
    assert.match(html, /<title>doc \[1\]\.pdf<\/title>/);
  });

  await t.test("ready -> initial load with the file content", async () => {
    panel.receive({ type: "ready" });
    await waitFor(() => loads().length === 1, 1000, "initial load");
    assert.equal(lastLoad().reload, false);
    assert.deepEqual(Buffer.from(lastLoad().data), pdfA);
    ack();
  });

  await t.test("watcher change -> reload after the delay", async () => {
    writeFileSync(file, pdfB);
    fireWatcher("change");
    await sleep(RELOAD_DELAY / 2);
    assert.equal(loads().length, 1, "no reload before the delay");
    await waitFor(() => loads().length === 2, 1000, "reload");
    assert.equal(lastLoad().reload, true);
    assert.deepEqual(Buffer.from(lastLoad().data), pdfB);
    ack();
  });

  await t.test("events of other files in the folder are ignored", async () => {
    writeFileSync(join(folder, "other.aux"), "x");
    fireWatcher("change", join(folder, "other.aux"));
    await sleep(RELOAD_DELAY * 3);
    assert.equal(loads().length, 2);
  });

  await t.test("same content (touch) -> no reload", async () => {
    const now = new Date();
    utimesSync(file, now, now);
    fireWatcher("change");
    await sleep(RELOAD_DELAY * 4);
    assert.equal(loads().length, 2);
  });

  await t.test("incomplete file (no %%EOF) waits for the rest", async () => {
    writeFileSync(file, pdfA.subarray(0, Math.floor(pdfA.length / 2)));
    fireWatcher("change");
    await sleep(RELOAD_DELAY + 400);
    assert.equal(loads().length, 2, "a half-written file is not sent");
    // The rest arrives without a watcher event; the retry finds it.
    writeFileSync(file, pdfA);
    await waitFor(() => loads().length === 3, 2000, "reload after the file is complete");
    assert.deepEqual(Buffer.from(lastLoad().data), pdfA);
    ack();
  });

  await t.test("hidden panel reloads when it becomes visible", async () => {
    panel.setVisible(false);
    writeFileSync(file, pdfB);
    fireWatcher("change");
    await sleep(RELOAD_DELAY * 4);
    assert.equal(loads().length, 3, "no reload while hidden");
    panel.setVisible(true);
    await waitFor(() => loads().length === 4, 1000, "reload when visible");
    assert.deepEqual(Buffer.from(lastLoad().data), pdfB);
    ack();
  });

  await t.test("a change without a watcher event is found by the poll", async () => {
    writeFileSync(file, pdfA);
    await waitFor(() => loads().length === 5, 2500, "reload from the poll");
    assert.deepEqual(Buffer.from(lastLoad().data), pdfA);
    ack();
    await sleep(1500);
    assert.equal(loads().length, 5, "the poll reports one change once");
  });

  await t.test("loadFailed -> retry", async () => {
    panel.receive({ type: "loadFailed", id: lastLoad().id, message: "x", passwordCancelled: false });
    await waitFor(() => loads().length === 6, 2000, "retry");
    ack();
  });

  await t.test("delete (temporary file renamed over the PDF) -> one reload, no delete message", async () => {
    rmSync(file);
    fireWatcher("delete");
    writeFileSync(file, pdfB);
    fireWatcher("create");
    await waitFor(() => loads().length === 7, 1000, "reload after replace");
    assert.equal(posted.filter((m) => m.type === "fileDeleted").length, 0);
    ack();
  });

  await t.test("history message sets the context keys of Go Back and Go Forward", () => {
    vscode.commands.calls.length = 0;
    panel.receive({ type: "history", canGoBack: true, canGoForward: false });
    assert.deepEqual(vscode.commands.calls, [
      ["setContext", "pdfLive.canNavigateBack", true],
      ["setContext", "pdfLive.canNavigateForward", false],
    ]);
  });

  await t.test("the Go Back command posts a navigate message", () => {
    provider.activePreview.navigate("back");
    assert.deepEqual(posted.at(-1), { type: "navigate", direction: "back" });
  });

  await t.test("the Print command asks the webview for the document", () => {
    provider.activePreview.print();
    assert.deepEqual(posted.at(-1), { type: "print" });
  });

  await t.test("a print message opens the print page in the browser", async () => {
    panel.receive({ type: "print", data: new Uint8Array(pdfB) });
    await waitFor(() => vscode.env.opened.length === 1, 1000, "openExternal");
    const url = vscode.env.opened[0];
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/[\w-]{32}\/$/);
    assert.equal(vscode.window.statusMessages.length, 1);

    const page = await fetch(url);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type"), /^text\/html/);
    assert.match(page.headers.get("content-security-policy"), /default-src 'none'.*frame-src 'self'/);
    assert.equal(page.headers.get("cache-control"), "no-store");
    const html = await page.text();
    assert.match(html, /<title>doc \[1\]\.pdf<\/title>/);
    assert.match(html, /<iframe id="pr-document" src="document\.pdf"/);

    const pdf = await fetch(new URL("document.pdf", url));
    assert.equal(pdf.status, 200);
    assert.equal(pdf.headers.get("content-type"), "application/pdf");
    assert.equal(pdf.headers.get("content-disposition"), "inline; filename=\"doc [1].pdf\"; filename*=UTF-8''doc%20%5B1%5D.pdf");
    assert.equal(pdf.headers.get("content-security-policy"), null, "a CSP can stop the PDF viewer of the browser");
    assert.deepEqual(Buffer.from(await pdf.arrayBuffer()), pdfB);
    assert.equal((await fetch(new URL("document.pdf", url))).status, 200, "a reload of the page loads the document again");

    const script = await fetch(new URL("print.js", url));
    assert.equal(script.status, 200);
    assert.equal(script.headers.get("content-type"), "text/javascript");
    for (const path of ["main.js", "pdf.worker.min.mjs", "cmaps/Adobe-Japan1-UCS2.bcmap"]) {
      assert.equal((await fetch(new URL(path, url))).status, 404, `only the files of the print page: ${path}`);
    }
    const key = new URL(url).pathname.split("/")[1];
    assert.equal(await rawGet(url, `/${key}/print.js`), 200, "control for the paths below");
    for (const path of [`/${key}/../extension.js`, `/${key}/%2e%2e/extension.js`, `/${key}/..%2fextension.js`, `/${key}/.hidden`]) {
      assert.equal(await rawGet(url, path), 404, path);
    }
    const unknown = await fetch(new URL("/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/", url));
    assert.equal(unknown.status, 404, "unknown key");
    assert.match(await unknown.text(), /expired/);
    assert.equal((await fetch(url, { method: "POST" })).status, 404);
  });

  await t.test("delete -> fileDeleted message", async () => {
    rmSync(file);
    fireWatcher("delete");
    await waitFor(() => posted.some((m) => m.type === "fileDeleted"), 1000, "fileDeleted");
  });
});

test("links with a fragment", async (t) => {
  const { PdfEditorProvider, PrintServer } = await loadModule();
  const folder = mkdtempSync(join(tmpdir(), "pdf-live-test-"));
  const file = join(folder, "doc.pdf");
  writeFileSync(file, pdfA);
  const fileUri = Uri.file(file);
  const printServer = new PrintServer(join(root, "dist", "webview"));
  const provider = new PdfEditorProvider(Uri.file(root), printServer);

  /** Editors that the stand-in for "vscode.openWith" opened. */
  const opened = [];
  const openWith = async (uri, viewType, options) => {
    // As VS Code: a new editor in the group options.viewColumn.
    const document = provider.openCustomDocument(uri);
    const panel = createPanel({ viewColumn: options.viewColumn });
    provider.resolveCustomEditor(document, panel);
    opened.push({ uri, viewType, options, document, panel });
  };
  vscode.commands.handlers.set("vscode.openWith", openWith);

  /** Opens a link as VS Code does: a document and an editor in a group. */
  const openLink = (fragment, panelOptions) => {
    const watcherCount = watchers.length;
    const document = provider.openCustomDocument(fileUri.with({ fragment }));
    assert.equal(document.uri.fragment, fragment);
    assert.equal(watchers.length, watcherCount, "the document of the link does not watch the file");
    const panel = createPanel(panelOptions);
    provider.resolveCustomEditor(document, panel);
    return { document, panel };
  };
  const linkClosed = (link) => waitFor(() => link.panel.disposed, 1000, "the editor of the link closes");

  t.after(() => {
    vscode.commands.handlers.delete("vscode.openWith");
    vscode.window.tabGroups.all = [];
    for (const editor of opened) {
      editor.panel.dispose();
      editor.document.dispose();
    }
    printServer.dispose();
    rmSync(folder, { recursive: true, force: true });
  });

  await t.test("a link to a file that is not open opens an editor of the file", async () => {
    // A link opens a preview editor (title in italics).
    vscode.window.tabGroups.all = [
      {
        viewColumn: 1,
        tabs: [{ input: new vscode.TabInputCustom(fileUri.with({ fragment: "page=5" }), "pdfLive.viewer"), isPreview: true }],
      },
    ];
    const link = openLink("page=5");
    await linkClosed(link);
    assert.equal(link.panel.webview.html, "", "the editor of the link shows no page");

    assert.equal(opened.length, 1);
    const { uri, viewType, options, panel } = opened[0];
    assert.equal(uri.toString(), fileUri.toString(), "the new editor has no fragment");
    assert.equal(viewType, "pdfLive.viewer");
    assert.deepEqual(options, { viewColumn: 1, preserveFocus: false, preview: true });

    panel.receive({ type: "ready" });
    await waitFor(() => panel.webview.posted.some((m) => m.type === "load"), 1000, "load");
    // The fragment goes before the first load, so that the webview shows its
    // target in place of the saved position.
    assert.deepEqual(
      panel.webview.posted.map((m) => m.type),
      ["showFragment", "load"],
    );
    assert.deepEqual(panel.webview.posted[0], { type: "showFragment", fragment: "page=5" });
    vscode.window.tabGroups.all = [];
  });

  await t.test("a link to a file that is open in the group goes to that editor", async () => {
    const editor = opened[0].panel;
    const link = openLink("nameddest=chapter.4");
    await linkClosed(link);
    assert.equal(opened.length, 1, "no new editor");
    assert.deepEqual(editor.webview.posted.at(-1), { type: "showFragment", fragment: "nameddest=chapter.4" });
    assert.deepEqual(editor.revealed, [{ column: 1, preserveFocus: false }]);
  });

  await t.test("a link in another group opens an editor in that group", async () => {
    // An editor in the background (not active) does not take the focus.
    const link = openLink("page=2", { viewColumn: 2, active: false });
    await linkClosed(link);
    assert.equal(opened.length, 2);
    assert.equal(opened[1].uri.toString(), fileUri.toString());
    assert.deepEqual(opened[1].options, { viewColumn: 2, preserveFocus: true, preview: false });
  });

  await t.test("an editor that VS Code shows in place of a new one gets the fragment", async () => {
    // With the setting "workbench.editor.revealIfOpen", VS Code activates the
    // editor in group 1 for a link in group 3.
    vscode.commands.handlers.set("vscode.openWith", async () => {
      opened[0].panel.active = true;
      opened[1].panel.active = false;
    });
    const link = openLink("search=Chapter&phrase=true", { viewColumn: 3 });
    await linkClosed(link);
    vscode.commands.handlers.set("vscode.openWith", openWith);
    assert.equal(opened.length, 2, "no new editor");
    assert.deepEqual(opened[0].panel.webview.posted.at(-1), { type: "showFragment", fragment: "search=Chapter&phrase=true" });
    assert.equal(opened[1].panel.webview.posted.filter((m) => m.type === "showFragment").length, 0);

    // The fragment was used and does not go to the next editor of the file.
    await openWith(fileUri, "pdfLive.viewer", { viewColumn: 4 });
    opened[2].panel.receive({ type: "ready" });
    await waitFor(() => opened[2].panel.webview.posted.some((m) => m.type === "load"), 1000, "load");
    assert.deepEqual(
      opened[2].panel.webview.posted.map((m) => m.type),
      ["load"],
    );
  });
});

test("the browser saves the printed document with its file name", async () => {
  const { inlineDisposition } = await loadModule();
  assert.equal(inlineDisposition("a.pdf"), "inline; filename=\"a.pdf\"; filename*=UTF-8''a.pdf");
  assert.equal(
    inlineDisposition('Über "100%" (v2).pdf'),
    "inline; filename=\"_ber _100__ (v2).pdf\"; filename*=UTF-8''%C3%9Cber%20%22100%25%22%20%28v2%29.pdf",
  );
});

test("print server removes idle jobs and then stops", async () => {
  const { PrintServer } = await loadModule();
  const server = new PrintServer(join(root, "dist", "webview"), 300);
  const job = { data: new Uint8Array(pdfA), title: "a.pdf" };
  const first = await server.add(job);
  await sleep(200);
  const second = await server.add(job);
  assert.equal(new URL(second).port, new URL(first).port, "one server for all jobs");
  assert.notEqual(second, first);
  await sleep(200);
  assert.equal((await fetch(second)).status, 200, "a request keeps the job");
  assert.equal((await fetch(first)).status, 404, "the first job expired");
  await sleep(450);
  await assert.rejects(fetch(second), "the server stops without jobs");
  const third = await server.add(job);
  assert.equal((await fetch(third)).status, 200, "the server starts again");
  server.dispose();
  await assert.rejects(fetch(third));
});
