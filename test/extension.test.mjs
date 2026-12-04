// Test of the extension host side (file watching, reload rules) with a
// stand-in for the "vscode" module. Real files in a temporary folder.
//
//   ./test/make-fixtures.sh && node --test test/extension.test.mjs

import * as esbuild from "esbuild";
import assert from "node:assert/strict";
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
    return uri;
  }
  get fsPath() {
    return this.path;
  }
  toString() {
    return `${this.scheme}://${this.path}`;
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
  window: {},
  env: {},
  commands: {
    calls: [],
    async executeCommand(...args) {
      vscode.commands.calls.push(args);
    },
  },
};

async function loadModule() {
  const result = await esbuild.build({
    entryPoints: [join(root, "src", "pdfEditorProvider.ts")],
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

function createPanel() {
  const viewState = new EventEmitter();
  const disposed = new EventEmitter();
  const received = new EventEmitter();
  const panel = {
    visible: true,
    active: true,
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
    dispose: () => disposed.fire(),
  };
  return panel;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
  const { PdfEditorProvider } = await loadModule();
  const folder = mkdtempSync(join(tmpdir(), "pdf-live-test-"));
  const file = join(folder, "doc [1].pdf");
  writeFileSync(file, pdfA);
  const uri = Uri.file(file);

  const provider = new PdfEditorProvider(Uri.file(root));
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

  await t.test("delete -> fileDeleted message", async () => {
    rmSync(file);
    fireWatcher("delete");
    await waitFor(() => posted.some((m) => m.type === "fileDeleted"), 1000, "fileDeleted");
  });
});
