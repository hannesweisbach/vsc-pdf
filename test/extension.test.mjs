// Test of the extension host side (file watching, reload rules) with a
// stand-in for the "vscode" module. Real files in a temporary folder.
//
//   ./test/make-fixtures.sh && node --test test/extension.test.mjs

import * as esbuild from "esbuild";
import assert from "node:assert/strict";
import { request } from "node:http";
import { connect } from "node:net";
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

class CancellationTokenSource {
  #cancelled = new EventEmitter();
  token = { isCancellationRequested: false, onCancellationRequested: this.#cancelled.event };
  cancel() {
    if (!this.token.isCancellationRequested) {
      this.token.isCancellationRequested = true;
      this.#cancelled.fire();
    }
  }
  dispose() {}
}

const watchers = [];
/** The settings of the fake "vscode": values by full name and scope, as inspect() gives them. */
const settings = {
  values: {},
  /** [name, value, target] of the calls of update(). */
  updates: [],
  /** The error that update() throws, for example for a settings file with errors. */
  updateError: null,
  changed: new EventEmitter(),
};

const vscode = {
  EventEmitter,
  Uri,
  FileSystemError,
  CancellationTokenSource,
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
      /** Time that readFile() takes, in milliseconds. */
      readDelay: 0,
      async readFile(uri) {
        if (vscode.workspace.fs.readDelay > 0) {
          await sleep(vscode.workspace.fs.readDelay);
        }
        try {
          return new Uint8Array(readFileSync(uri.fsPath));
        } catch {
          throw new FileSystemError("FileNotFound");
        }
      },
      /** A promise that each write waits for, or undefined. */
      writeGate: undefined,
      /** The number of writes, the writes that run, and the most that ran at one time. */
      writeCount: 0,
      writing: 0,
      maxWriting: 0,
      async writeFile(uri, data) {
        const fs = vscode.workspace.fs;
        fs.writeCount++;
        fs.writing++;
        fs.maxWriting = Math.max(fs.maxWriting, fs.writing);
        try {
          await fs.writeGate;
          writeFileSync(uri.fsPath, data);
        } finally {
          fs.writing--;
        }
      },
      async delete(uri) {
        rmSync(uri.fsPath);
      },
    },
    /** As VS Code for a file outside the workspace: the full path. */
    asRelativePath: (uri) => (typeof uri === "string" ? uri : uri.fsPath),
    getConfiguration: (section) => {
      const name = (key) => `${section}.${key}`;
      return {
        get: (key, fallback) => {
          if (name(key) === "pdfLive.reloadDelay") {
            return RELOAD_DELAY;
          }
          const value = settings.values[name(key)];
          return value?.workspaceValue ?? value?.globalValue ?? fallback;
        },
        inspect: (key) => ({ key: name(key), ...settings.values[name(key)] }),
        async update(key, value, target) {
          if (settings.updateError) {
            throw settings.updateError;
          }
          settings.updates.push([name(key), value, target]);
          const values = (settings.values[name(key)] ??= {});
          values[target === vscode.ConfigurationTarget.Global ? "globalValue" : "workspaceValue"] = value;
          settings.changed.fire({
            affectsConfiguration: (s) => name(key) === s || name(key).startsWith(`${s}.`),
          });
        },
      };
    },
    onDidChangeConfiguration: (listener) => settings.changed.event(listener),
  },
  ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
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
    warnings: [],
    /** The options of each warning: { modal, detail } or undefined. */
    warningOptions: [],
    /** The button that the user clicks in the next warning. */
    warningAnswer: undefined,
    async showWarningMessage(text, ...rest) {
      vscode.window.warnings.push(text);
      vscode.window.warningOptions.push(typeof rest[0] === "object" ? rest[0] : undefined);
      return vscode.window.warningAnswer;
    },
    /** The open input boxes. A test closes one with its answer(), undefined for no input. */
    inputBoxes: [],
    showInputBox(options, token) {
      return new Promise((resolve) => {
        const box = {
          options,
          answer(value) {
            const index = vscode.window.inputBoxes.indexOf(box);
            if (index >= 0) {
              vscode.window.inputBoxes.splice(index, 1);
              resolve(value);
            }
          },
        };
        vscode.window.inputBoxes.push(box);
        token?.onCancellationRequested(() => box.answer(undefined));
      });
    },
  },
  env: {
    opened: [],
    /** What openExternal returns: false if the browser did not open. */
    openResult: true,
    /** The addresses given to asExternalUri. */
    resolved: [],
    async asExternalUri(uri) {
      vscode.env.resolved.push(uri.toString());
      // As in a remote window: the address of a forwarded port.
      return Uri.parse(uri.toString().replace(/127\.0\.0\.1:\d+/, "localhost:4000"));
    },
    async openExternal(uri) {
      vscode.env.opened.push(uri.toString());
      return vscode.env.openResult;
    },
    clipboard: {
      text: "",
      async writeText(text) {
        vscode.env.clipboard.text = text;
      },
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
      contents: 'export { PdfEditorProvider } from "./src/pdfEditorProvider"; export { PrintServer, clientSocketUid, inlineDisposition, userRefusal } from "./src/printServer"; export { annotationKeys } from "./src/pdf/comments";',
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
    setActive(value) {
      panel.active = value;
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

/** Sends a raw HTTP request and returns the raw answer ("" if there is none within 2 s). */
function rawRequest(url, text) {
  const { hostname, port } = new URL(url);
  return new Promise((resolve, reject) => {
    let answer = "";
    const socket = connect({ host: hostname, port: Number(port) }, () => socket.write(text));
    socket.setEncoding("latin1");
    socket.on("data", (data) => (answer += data));
    socket.on("end", () => resolve(answer));
    socket.on("error", reject);
    socket.setTimeout(2000, () => {
      socket.destroy();
      resolve(answer);
    });
  });
}

/**
 * GET on a new connection from a client address. options: host (the server
 * address to use) and localAddress. Returns the status and the text.
 */
function getFrom(url, options) {
  const { port, pathname } = new URL(url);
  return new Promise((resolve, reject) => {
    request({ ...options, port, path: pathname, agent: false }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => (text += chunk));
      response.on("end", () => resolve({ status: response.statusCode, text }));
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
    assert.match(html, /"commentsLocation":"left"/);
  });

  await t.test("ready -> initial load with the file content", async () => {
    panel.receive({ type: "ready" });
    await waitFor(() => loads().length === 1, 1000, "initial load");
    // In case the settings changed while the webview loaded.
    assert.deepEqual(posted[0], { type: "commentsLocation", side: "left" });
    assert.deepEqual(posted[1], { type: "commentAuthor", author: "" });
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
      ["setContext", "pdfLive.viewerFocus", false],
    ]);
  });

  await t.test("focus messages set the context key of Ctrl+P", () => {
    const focusKey = () => vscode.commands.calls.filter((call) => call[1] === "pdfLive.viewerFocus").at(-1)?.[2];
    panel.receive({ type: "focus", focused: true });
    assert.equal(focusKey(), true);
    panel.receive({ type: "focus", focused: false });
    assert.equal(focusKey(), false);
    panel.receive({ type: "focus", focused: true });
    // Another editor becomes active. The webview does not always tell that it lost the focus.
    panel.setActive(false);
    assert.equal(focusKey(), false);
    panel.setActive(true);
    assert.equal(focusKey(), false, "until the webview tells that it has the focus");
    assert.deepEqual(posted.at(-1), { type: "checkFocus" }, "the webview is asked");
    panel.receive({ type: "focus", focused: true });
    assert.equal(focusKey(), true);
  });

  await t.test("the Go Back command posts a navigate message", () => {
    provider.activePreview.navigate("back");
    assert.deepEqual(posted.at(-1), { type: "navigate", direction: "back" });
  });

  await t.test("the Toggle Comments command posts a toggleComments message", () => {
    provider.activePreview.toggleComments();
    assert.deepEqual(posted.at(-1), { type: "toggleComments" });
  });

  await t.test("Move to Right Sidebar changes the setting, and every viewer is told", async () => {
    const other = createPanel({ active: false });
    provider.resolveCustomEditor(document, other);
    try {
      // The messages after this point. The webview of `panel` has had one on "ready".
      const start = new Map([panel, other].map((p) => [p, p.webview.posted.length]));
      const told = (p) => p.webview.posted.slice(start.get(p)).filter((m) => m.type === "commentsLocation");
      panel.receive({ type: "moveComments", side: "right" });
      await waitFor(() => told(panel).length === 1, 1000, "commentsLocation");
      assert.deepEqual(settings.updates, [["pdfLive.comments.location", "right", vscode.ConfigurationTarget.Global]]);
      assert.deepEqual(told(panel), [{ type: "commentsLocation", side: "right" }]);
      assert.deepEqual(told(other), [{ type: "commentsLocation", side: "right" }]);

      // A new viewer starts with the comments on the right.
      const third = createPanel({ active: false });
      provider.resolveCustomEditor(document, third);
      assert.match(third.webview.html, /"commentsLocation":"right"/);
      third.dispose();

      // A value in the workspace settings takes precedence: it changes there.
      settings.values["pdfLive.comments.location"].workspaceValue = "right";
      panel.receive({ type: "moveComments", side: "left" });
      await waitFor(() => told(panel).length === 2, 1000, "commentsLocation");
      assert.deepEqual(settings.updates.at(-1), ["pdfLive.comments.location", "left", vscode.ConfigurationTarget.Workspace]);
      assert.deepEqual(told(other).at(-1), { type: "commentsLocation", side: "left" });
      assert.deepEqual(settings.values["pdfLive.comments.location"], { globalValue: "right", workspaceValue: "left" });

      // Other settings do not move the comments.
      settings.changed.fire({ affectsConfiguration: (s) => s === "pdfLive.reloadDelay" || s === "pdfLive" });
      assert.equal(told(panel).length, 2);

      // A settings file with errors: VS Code cannot write it.
      settings.updateError = new Error("Unable to write into user settings.");
      panel.receive({ type: "moveComments", side: "right" });
      await waitFor(() => vscode.window.errors.length > 0, 1000, "error message");
      assert.match(vscode.window.errors.at(-1), /^Cannot move the comments: Unable to write into user settings\.$/);
      assert.equal(told(panel).length, 2);
    } finally {
      settings.updateError = null;
      vscode.window.errors.length = 0;
      delete settings.values["pdfLive.comments.location"];
      settings.updates.length = 0;
      other.dispose();
    }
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
    assert.deepEqual(vscode.env.resolved, [], "openExternal forwards the port itself: not twice");
    assert.equal(vscode.window.statusMessages.length, 1);

    const page = await fetch(url);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type"), /^text\/html/);
    assert.match(page.headers.get("content-security-policy"), /default-src 'none'.*frame-src 'self'/);
    assert.equal(page.headers.get("cache-control"), "no-store");
    const html = await page.text();
    assert.match(html, /<title>doc \[1\]\.pdf<\/title>/);
    assert.match(html, /<iframe id="pr-document" src="document\.pdf"/, "the frame shows the document also without print.js");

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

  await t.test("if the browser does not open, a warning offers the address of the print page", async () => {
    vscode.env.openResult = false;
    vscode.window.warningAnswer = "Copy Address";
    try {
      panel.receive({ type: "print", data: new Uint8Array(pdfA) });
      await waitFor(() => vscode.env.clipboard.text, 1000, "clipboard");
    } finally {
      vscode.env.openResult = true;
      vscode.window.warningAnswer = undefined;
    }
    const opened = vscode.env.opened.at(-1);
    assert.match(vscode.window.warnings.at(-1), /did not open the print page of doc \[1\]\.pdf/);
    assert.equal(vscode.window.statusMessages.length, 1, "no message that the page opened");
    assert.deepEqual(vscode.env.resolved, [opened], "the address for a browser outside VS Code");
    assert.equal(vscode.env.clipboard.text, opened.replace(/127\.0\.0\.1:\d+/, "localhost:4000"));
    assert.equal((await fetch(opened)).status, 200, "the page stays for the copied address");

    // The user closes the warning: nobody will open the page. The new job
    // has replaced the job of the copied address, which is of the same file.
    vscode.env.openResult = false;
    try {
      panel.receive({ type: "print", data: new Uint8Array(pdfA) });
      await waitFor(() => vscode.window.warnings.length === 2, 1000, "second warning");
      await sleep(50);
    } finally {
      vscode.env.openResult = true;
    }
    await assert.rejects(fetch(vscode.env.opened.at(-1)), "the job is removed, and the server stops without jobs");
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
      ["commentsLocation", "commentAuthor", "showFragment", "load"],
    );
    assert.deepEqual(panel.webview.posted[2], { type: "showFragment", fragment: "page=5" });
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
      ["commentsLocation", "commentAuthor", "load"],
    );
  });

  await t.test("a link that VS Code cannot open shows an error", async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    vscode.commands.handlers.set("vscode.openWith", async () => {
      throw new Error("The editor could not be opened.");
    });
    const errors = vscode.window.errors.length;
    try {
      const link = openLink("page=2", { viewColumn: 5 });
      await linkClosed(link);
      await sleep(50);
    } finally {
      vscode.commands.handlers.set("vscode.openWith", openWith);
      process.off("unhandledRejection", onUnhandled);
    }
    assert.deepEqual(vscode.window.errors.slice(errors), ["Cannot open doc.pdf#page=2: The editor could not be opened."]);
    assert.deepEqual(unhandled, [], "no unhandled rejection in the extension host");
  });
});

test("password prompts: one at a time, each for the latest request of its editor", async (t) => {
  const { PdfEditorProvider, PrintServer } = await loadModule();
  const folder = mkdtempSync(join(tmpdir(), "pdf-live-test-"));
  const printServer = new PrintServer(join(root, "dist", "webview"));
  const provider = new PdfEditorProvider(Uri.file(root), printServer);
  const editors = [];
  const open = (name) => {
    const path = join(folder, name);
    writeFileSync(path, pdfA);
    const document = provider.openCustomDocument(Uri.file(path));
    const panel = createPanel();
    provider.resolveCustomEditor(document, panel);
    editors.push({ document, panel });
    return panel;
  };
  t.after(() => {
    for (const { panel, document } of editors) {
      panel.dispose();
      document.dispose();
    }
    printServer.dispose();
    rmSync(folder, { recursive: true, force: true });
  });
  const boxes = vscode.window.inputBoxes;
  const shows = (title) => boxes.length === 1 && boxes[0].options.title === title;
  const passwords = (panel) => panel.webview.posted.filter((m) => m.type === "password");

  // Two password-protected PDFs, restored side by side: VS Code shows one
  // input box at a time, and a second one would close the first.
  const a = open("a.pdf");
  const b = open("b.pdf");
  a.receive({ type: "passwordRequest", id: 1, incorrect: false });
  b.receive({ type: "passwordRequest", id: 1, incorrect: false });
  await waitFor(() => shows("a.pdf"), 1000, "the prompt of a.pdf");
  await sleep(50);
  assert.equal(boxes.length, 1, "one prompt at a time");
  assert.equal(boxes[0].options.prompt, `Enter the password of ${join(folder, "a.pdf")}.`, "the prompt names the file");
  boxes[0].answer("secret a");
  await waitFor(() => shows("b.pdf"), 1000, "then the prompt of b.pdf");
  assert.deepEqual(passwords(a), [{ type: "password", id: 1, password: "secret a" }]);

  // A new request of b.pdf, for example after a reload, closes its prompt.
  b.receive({ type: "passwordRequest", id: 2, incorrect: true });
  await waitFor(() => boxes.length === 1 && /^Incorrect password/.test(boxes[0].options.prompt), 1000, "the new prompt");
  assert.equal(boxes[0].options.prompt, `Incorrect password. Enter the password of ${join(folder, "b.pdf")}.`);
  assert.deepEqual(passwords(b), [{ type: "password", id: 1, password: null }], "the answer to the closed prompt");
  boxes[0].answer(undefined); // closed without a password
  await waitFor(() => passwords(b).length === 2, 1000, "the answer");
  assert.deepEqual(passwords(b)[1], { type: "password", id: 2, password: null });

  // A closed editor closes its prompt, and the next prompt shows.
  a.receive({ type: "passwordRequest", id: 2, incorrect: false });
  b.receive({ type: "passwordRequest", id: 3, incorrect: false });
  await waitFor(() => shows("a.pdf"), 1000, "the prompt of a.pdf");
  a.dispose();
  await waitFor(() => shows("b.pdf"), 1000, "the prompt of b.pdf");
  boxes[0].answer("secret b");
  await waitFor(() => passwords(b).length === 3, 1000, "the answer");
  assert.deepEqual(passwords(b)[2], { type: "password", id: 3, password: "secret b" });
  assert.equal(boxes.length, 0);
});

test("a reload that the viewer asks for while the file is read is not lost", async (t) => {
  const { PdfEditorProvider, PrintServer } = await loadModule();
  const folder = mkdtempSync(join(tmpdir(), "pdf-live-test-"));
  const file = join(folder, "doc.pdf");
  writeFileSync(file, pdfA);
  const printServer = new PrintServer(join(root, "dist", "webview"));
  const provider = new PdfEditorProvider(Uri.file(root), printServer);
  const document = provider.openCustomDocument(Uri.file(file));
  const watcher = watchers.at(-1);
  const panel = createPanel();
  provider.resolveCustomEditor(document, panel);
  t.after(() => {
    vscode.workspace.fs.readDelay = 0;
    panel.dispose();
    document.dispose();
    printServer.dispose();
    rmSync(folder, { recursive: true, force: true });
  });
  const loads = () => panel.webview.posted.filter((m) => m.type === "load");
  panel.receive({ type: "ready" });
  await waitFor(() => loads().length === 1, 1000, "initial load");

  // The viewer asks for a reload (Enter Password, as Reload Document) twice
  // while the file is read. Then a change event comes, but the bytes are the
  // same: the change alone would not load them again.
  vscode.workspace.fs.readDelay = 300;
  panel.receive({ type: "reload" });
  await sleep(20);
  panel.receive({ type: "reload" });
  watcher.change.fire(Uri.file(file));
  await sleep(RELOAD_DELAY + 50);
  vscode.workspace.fs.readDelay = 0;
  await waitFor(() => loads().length === 3, 2000, "both reloads");
  await sleep(100);
  assert.equal(loads().length, 3, "the change does not load the same bytes once more");
});

test("comment edits: Undo, save, a new build of the file, backup, revert", async (t) => {
  const { PdfEditorProvider, PrintServer } = await loadModule();
  const fixtures = join(root, "test", "fixtures");
  const original = readFileSync(join(fixtures, "comments.pdf"));
  // The same comments with other object numbers, as after a new build.
  const rebuilt = readFileSync(join(fixtures, "comments-classic.pdf"));
  const folder = mkdtempSync(join(tmpdir(), "pdf-live-test-"));
  const file = join(folder, "comments.pdf");
  writeFileSync(file, original);
  const printServer = new PrintServer(join(root, "dist", "webview"));
  const provider = new PdfEditorProvider(Uri.file(root), printServer);
  /** The events for the dirty state and Undo. */
  const changes = [];
  provider.onDidChangeCustomDocument((event) => changes.push(event));
  const document = provider.openCustomDocument(Uri.file(file));
  const watcher = watchers.at(-1);
  const panel = createPanel();
  const other = createPanel({ viewColumn: 2, active: false });
  provider.resolveCustomEditor(document, panel);
  provider.resolveCustomEditor(document, other);
  const disposables = [panel, other, document];
  t.after(() => {
    for (const d of disposables) {
      d.dispose();
    }
    printServer.dispose();
    vscode.window.warningAnswer = undefined;
    delete settings.values["pdfLive.comments.author"];
    rmSync(folder, { recursive: true, force: true });
  });
  const loadsOf = (p) => p.webview.posted.filter((m) => m.type === "load");
  const loads = () => loadsOf(panel);
  const lastLoad = () => loads().at(-1);
  /** Waits for the next load of the panel. */
  const nextLoad = async (p = panel) => {
    const count = loadsOf(p).length;
    await waitFor(() => loadsOf(p).length > count, 2000, "a load");
    return loadsOf(p).at(-1);
  };
  const has = (data, text) => Buffer.from(data).includes(text);
  let requestId = 0;
  /** Sends an edit as the webview does. Returns whether the extension made it. */
  const edit = async (request, base = lastLoad().comments.base) => {
    const id = ++requestId;
    panel.receive({ type: "editComment", requestId: id, base, edit: request });
    const result = await waitFor(
      () => panel.webview.posted.find((m) => m.type === "editResult" && m.requestId === id),
      2000,
      "the result of the edit",
    );
    return result.applied;
  };

  panel.receive({ type: "ready" });
  other.receive({ type: "ready" });
  await waitFor(() => loads().length === 1 && loadsOf(other).length === 1, 1000, "initial loads");
  assert.deepEqual(lastLoad().comments, { base: 1, uids: {}, readOnly: null });
  assert.deepEqual(Buffer.from(lastLoad().data), original);

  let noteUid;
  await t.test("the first comment asks for the name of the user", async () => {
    const loaded = nextLoad();
    const loadedOther = nextLoad(other);
    const applied = edit({ kind: "note", pageIndex: 0, x: 100, y: 700, text: "A new note." });
    await waitFor(() => vscode.window.inputBoxes.length === 1, 1000, "the prompt for the name");
    vscode.window.inputBoxes[0].answer(" Dora ");
    assert.equal(await applied, true);
    assert.deepEqual(settings.updates.at(-1), ["pdfLive.comments.author", "Dora", vscode.ConfigurationTarget.Global]);
    assert.deepEqual(panel.webview.posted.filter((m) => m.type === "commentAuthor").at(-1), { type: "commentAuthor", author: "Dora" });

    const load = await loaded;
    assert.ok(has(load.data, "/Contents (A new note.)") && has(load.data, "/T (Dora)"));
    assert.deepEqual(load.data.subarray(0, original.length), new Uint8Array(original), "an incremental update");
    const [[id, uid]] = Object.entries(load.comments.uids);
    assert.match(id, /^\d+R$/);
    noteUid = uid;
    assert.deepEqual(Buffer.from((await loadedOther).data), Buffer.from(load.data), "every editor of the file shows the edit");
    assert.equal(changes.length, 1);
    assert.equal(changes[0].label, "Add Comment");
    assert.equal(changes[0].document, document);
  });

  await t.test("Undo and Redo", async () => {
    const withNote = lastLoad().data;
    let loaded = nextLoad();
    changes[0].undo();
    assert.deepEqual(Buffer.from((await loaded).data), original);
    loaded = nextLoad();
    changes[0].redo();
    assert.deepEqual(Buffer.from((await loaded).data), Buffer.from(withNote), "the same bytes again");
  });

  await t.test("save writes the content on screen, and its file event does not reload", async () => {
    await provider.saveCustomDocument(document);
    assert.deepEqual(readFileSync(file), Buffer.from(lastLoad().data));
    const count = loads().length;
    watcher.change.fire(Uri.file(file));
    await sleep(RELOAD_DELAY * 4);
    assert.equal(loads().length, count);
  });

  await t.test("Undo after a save removes the comment from the file with the next save", async () => {
    let loaded = nextLoad();
    changes[0].undo();
    await loaded;
    await provider.saveCustomDocument(document);
    assert.deepEqual(readFileSync(file), original);
    loaded = nextLoad();
    changes[0].redo();
    await loaded;
    await provider.saveCustomDocument(document);
    assert.ok(has(readFileSync(file), "(A new note.)"));
  });

  await t.test("a change or delete of comments of other people needs a confirmation", async () => {
    const warnings = vscode.window.warnings;
    assert.equal(await edit({ kind: "edit", target: { id: "1R" }, text: "Changed.", authors: ["Anna"] }), false);
    assert.equal(warnings.at(-1), "Change the comment of Anna?");
    assert.equal(vscode.window.warningOptions.at(-1).modal, true);

    vscode.window.warningAnswer = "Delete";
    const loaded = nextLoad();
    assert.equal(await edit({ kind: "delete", target: { id: "1R" }, authors: ["Anna", "Bob", "Anna"] }), true);
    assert.equal(warnings.at(-1), "Delete the comment and its 2 replies?");
    assert.equal(vscode.window.warningOptions.at(-1).detail, "Written by Anna and Bob.");
    const load = await loaded;
    assert.ok(!has(load.data.subarray(original.length), "/Contents (Cite"), "the update has no copy of the comment");
    vscode.window.warningAnswer = undefined;

    // The own comments: no question.
    const count = warnings.length;
    assert.equal(await edit({ kind: "edit", target: { uid: noteUid }, text: "Mine.", authors: ["Dora"] }), true);
    assert.equal(warnings.length, count);
    assert.equal(changes.at(-1).label, "Change Comment");
  });

  await t.test("a request without the fields of its kind is refused", async () => {
    const count = changes.length;
    assert.equal(await edit({ kind: "note", pageIndex: 0, x: Number.NaN, y: 1, text: "x" }), false);
    assert.equal(await edit({ kind: "markup", subtype: "Squiggly", pageIndex: 0, quadPoints: [0, 0, 1, 0, 0, 1, 1, 1], text: "" }), false);
    assert.equal(await edit({ kind: "delete", target: {}, authors: [] }), false);
    assert.equal(await edit({ kind: "rename" }), false);
    assert.equal(changes.length, count);
  });

  await t.test("an edit of an annotation that the viewer showed in an older file is refused", async () => {
    assert.equal(await edit({ kind: "reply", target: { id: "14R" }, text: "Late." }, 0), false);
    assert.match(vscode.window.warnings.at(-1), /changed while you edited/);
  });

  await t.test("after a new build, the edits that are not saved apply to the new file", async () => {
    await provider.saveCustomDocument(document);
    const replied = nextLoad();
    assert.equal(await edit({ kind: "reply", target: { id: "14R" }, text: "Not saved." }), true);
    await replied;

    const loaded = nextLoad();
    writeFileSync(file, rebuilt);
    watcher.change.fire(Uri.file(file));
    const load = await loaded;
    assert.equal(load.comments.base, 2);
    assert.deepEqual(load.data.subarray(0, rebuilt.length), new Uint8Array(rebuilt));
    assert.ok(has(load.data, "(Not saved.)"));
    // The note of Carl is 15 0 R in the new build.
    assert.ok(has(load.data, "/IRT 15 0 R"), "the reply finds its comment by its key");
    assert.ok(!has(load.data, "(Mine.)"), "the saved edits were in the old file");
  });

  await t.test("a backup keeps the edits that are not saved", async () => {
    const destination = Uri.file(join(folder, "backup"));
    const backup = await provider.backupCustomDocument(document, { destination });
    const restored = await provider.openCustomDocument(Uri.file(file), { backupId: backup.id });
    const restoredPanel = createPanel();
    disposables.push(restoredPanel, restored);
    provider.resolveCustomEditor(restored, restoredPanel);
    restoredPanel.receive({ type: "ready" });
    await waitFor(() => loadsOf(restoredPanel).length === 1, 1000, "the load of the restored editor");
    assert.ok(has(loadsOf(restoredPanel)[0].data, "(Not saved.)"));
    backup.delete();
    await waitFor(() => !statSyncSafe(destination.fsPath), 1000, "the backup is deleted");
  });

  await t.test("revert drops the edits that are not saved", async () => {
    const loaded = nextLoad();
    await provider.revertCustomDocument(document);
    assert.deepEqual(Buffer.from((await loaded).data), rebuilt);
  });

  await t.test("edits that do not fit a new build are dropped with a message", async () => {
    const replied = nextLoad();
    assert.equal(await edit({ kind: "reply", target: { id: "15R" }, text: "Gone soon." }), true);
    await replied;
    const loaded = nextLoad();
    writeFileSync(file, pdfA);
    watcher.change.fire(Uri.file(file));
    assert.deepEqual(Buffer.from((await loaded).data), pdfA);
    assert.match(vscode.window.warnings.at(-1), /cannot apply 1 change of the comments to the current comments\.pdf/);
  });

  await t.test("an encrypted file takes no comments", async () => {
    const loaded = nextLoad();
    writeFileSync(file, readFileSync(join(fixtures, "encrypted.pdf")));
    watcher.change.fire(Uri.file(file));
    assert.match((await loaded).comments.readOnly, /encrypted/);
    assert.equal(await edit({ kind: "note", pageIndex: 0, x: 1, y: 1, text: "x" }), false);
  });
});

test("comment edits: revert, backup and reads around a save", async (t) => {
  const { PdfEditorProvider, PrintServer } = await loadModule();
  const fixtures = join(root, "test", "fixtures");
  const original = readFileSync(join(fixtures, "comments.pdf"));
  const folder = mkdtempSync(join(tmpdir(), "pdf-live-test-"));
  const file = join(folder, "comments.pdf");
  writeFileSync(file, original);
  const printServer = new PrintServer(join(root, "dist", "webview"));
  const provider = new PdfEditorProvider(Uri.file(root), printServer);
  const changes = [];
  provider.onDidChangeCustomDocument((event) => changes.push(event));
  const document = provider.openCustomDocument(Uri.file(file));
  const watcher = watchers.at(-1);
  const panel = createPanel();
  provider.resolveCustomEditor(document, panel);
  const disposables = [panel, document];
  t.after(() => {
    for (const d of disposables) {
      d.dispose();
    }
    printServer.dispose();
    vscode.window.warningAnswer = undefined;
    delete settings.values["pdfLive.comments.author"];
    rmSync(folder, { recursive: true, force: true });
  });
  const loadsOf = (p) => p.webview.posted.filter((m) => m.type === "load");
  const lastLoad = () => loadsOf(panel).at(-1);
  const nextLoad = async (p = panel) => {
    const count = loadsOf(p).length;
    await waitFor(() => loadsOf(p).length > count, 2000, "a load");
    return loadsOf(p).at(-1);
  };
  const count = (data, text) => Buffer.from(data).toString("latin1").split(text).length - 1;
  let requestId = 0;
  const edit = async (request, base = lastLoad().comments.base) => {
    const id = ++requestId;
    panel.receive({ type: "editComment", requestId: id, base, edit: request });
    const result = await waitFor(
      () => panel.webview.posted.find((m) => m.type === "editResult" && m.requestId === id),
      2000,
      "the result of the edit",
    );
    return result.uid;
  };
  /** Adds a note and waits for the load that shows it. */
  const addNote = async (text) => {
    const loaded = nextLoad();
    const uid = await edit({ kind: "note", pageIndex: 0, x: 100, y: 600, text });
    assert.ok(uid, `the note "${text}"`);
    await loaded;
    return { uid, change: changes.at(-1) };
  };
  /** Opens the backup in a new editor and returns its first load. */
  const restore = async () => {
    const destination = Uri.file(join(folder, `backup-${requestId}`));
    const backup = await provider.backupCustomDocument(document, { destination });
    const restored = await provider.openCustomDocument(Uri.file(file), { backupId: backup.id });
    const restoredPanel = createPanel({ viewColumn: 2, active: false });
    disposables.push(restoredPanel, restored);
    provider.resolveCustomEditor(restored, restoredPanel);
    restoredPanel.receive({ type: "ready" });
    await waitFor(() => loadsOf(restoredPanel).length === 1, 1000, "the load of the restored editor");
    return loadsOf(restoredPanel)[0];
  };

  panel.receive({ type: "ready" });
  await waitFor(() => loadsOf(panel).length === 1, 1000, "the initial load");

  await t.test("without a name in the settings, a comment without an author is not the own one", async () => {
    assert.equal(await edit({ kind: "edit", target: { id: "14R" }, text: "x", authors: [""] }), null);
    assert.equal(vscode.window.warnings.at(-1), "Change the comment of an unknown author?");
    settings.values["pdfLive.comments.author"] = { globalValue: "Dora" };
  });

  let saved;
  await t.test("revert goes back to the last save, and Undo and Redo work after it", async () => {
    saved = await addNote("Saved note.");
    await provider.saveCustomDocument(document);
    const disk = readFileSync(file);
    await addNote("Not saved.");
    const base = lastLoad().comments.base;
    let loaded = nextLoad();
    await provider.revertCustomDocument(document);
    let load = await loaded;
    assert.deepEqual(Buffer.from(load.data), disk);
    assert.equal(load.comments.base, base, "the file did not change: the base stays");
    // VS Code keeps the Undo steps up to the save.
    loaded = nextLoad();
    saved.change.undo();
    assert.deepEqual(Buffer.from((await loaded).data), original);
    loaded = nextLoad();
    saved.change.redo();
    load = await loaded;
    assert.deepEqual(Buffer.from(load.data), disk);
    assert.equal(count(load.data, "(Saved note.)"), 1, "no second copy");
  });

  await t.test("an edit of a comment that is not there any more is refused", async () => {
    const gone = await addNote("Undone.");
    const loaded = nextLoad();
    gone.change.undo();
    await loaded;
    const steps = changes.length;
    assert.equal(await edit({ kind: "delete", target: { uid: gone.uid }, authors: ["Dora"] }), null);
    assert.equal(vscode.window.warnings.at(-1), "The comment is not in the PDF any more.");
    assert.equal(await edit({ kind: "reply", target: { id: "999R" }, text: "x" }), null);
    assert.equal(changes.length, steps, "no Undo step");
  });

  await t.test("a backup keeps the saved edits: a restored editor can change and undo them", async () => {
    // An edit of the saved note names it by its uid.
    const loaded = nextLoad();
    assert.ok(await edit({ kind: "edit", target: { uid: saved.uid }, text: "Changed after the save.", authors: ["Dora"] }));
    const changed = await loaded;
    assert.deepEqual(Buffer.from((await restore()).data), Buffer.from(changed.data));

    // Undo of the edit and of the saved note.
    let undone = nextLoad();
    changes.at(-1).undo();
    await undone;
    undone = nextLoad();
    saved.change.undo();
    assert.deepEqual(Buffer.from((await undone).data), original);
    assert.deepEqual(Buffer.from((await restore()).data), original, "the saved note stays removed");
    const redone = nextLoad();
    saved.change.redo();
    await redone;
  });

  await t.test("a read that overlaps a save is not a change on disk", async () => {
    await addNote("Saved with the second save.");
    const before = readFileSync(file);
    const base = lastLoad().comments.base;
    const start = document.readStarted();
    await provider.saveCustomDocument(document);
    // The read got the file from before the write.
    const content = document.contentFor(new Uint8Array(before), start);
    assert.equal(content.base, base);
    assert.deepEqual(Buffer.from(content.bytes), readFileSync(file));
  });

  await t.test("the file from before the save, written back, is a change on disk", async () => {
    const base = lastLoad().comments.base;
    const loaded = nextLoad();
    writeFileSync(file, original);
    watcher.change.fire(Uri.file(file));
    const load = await loaded;
    assert.deepEqual(Buffer.from(load.data), original, "the saved notes are not in the file any more");
    assert.equal(load.comments.base, base + 1);
  });

  await t.test("a file that cannot be read keeps the edits that are not saved", async () => {
    await addNote("Kept.");
    // The offset after startxref is not a number. The file still ends with %%EOF.
    const damaged = Buffer.from(original);
    const offset = original.lastIndexOf("startxref") + 10;
    damaged.fill("x", offset, original.indexOf("\n", offset));
    let loaded = nextLoad();
    writeFileSync(file, damaged);
    watcher.change.fire(Uri.file(file));
    let load = await loaded;
    assert.match(load.comments.readOnly, /cannot be read/);
    assert.deepEqual(Buffer.from(load.data), damaged);
    assert.match(vscode.window.warnings.at(-1), /cannot show 1 change of the comments that you did not save .* keeps them/);
    await assert.rejects(provider.saveCustomDocument(document), /cannot write the comments into comments\.pdf/);
    assert.deepEqual(readFileSync(file), damaged, "the save did not write");

    loaded = nextLoad();
    writeFileSync(file, original);
    watcher.change.fire(Uri.file(file));
    load = await loaded;
    assert.equal(load.comments.readOnly, null);
    assert.equal(count(load.data, "(Kept.)"), 1, "the edit is back on the next readable file");
  });
});

test("comment edits: saves, held edits, Revert, backups and changes on disk", async (t) => {
  const { PdfEditorProvider, PrintServer } = await loadModule();
  const fixtures = join(root, "test", "fixtures");
  const original = readFileSync(join(fixtures, "comments.pdf"));
  const folder = mkdtempSync(join(tmpdir(), "pdf-live-test-"));
  const file = join(folder, "comments.pdf");
  writeFileSync(file, original);
  settings.values["pdfLive.comments.author"] = { globalValue: "Dora" };
  const fs = vscode.workspace.fs;
  const printServer = new PrintServer(join(root, "dist", "webview"));
  const provider = new PdfEditorProvider(Uri.file(root), printServer);
  const changes = [];
  provider.onDidChangeCustomDocument((event) => changes.push(event));
  const document = provider.openCustomDocument(Uri.file(file));
  const watcher = watchers.at(-1);
  const panel = createPanel();
  provider.resolveCustomEditor(document, panel);
  const disposables = [panel, document];
  t.after(() => {
    fs.writeGate = undefined;
    for (const d of disposables) {
      d.dispose();
    }
    printServer.dispose();
    delete settings.values["pdfLive.comments.author"];
    rmSync(folder, { recursive: true, force: true });
  });
  const loadsOf = (p) => p.webview.posted.filter((m) => m.type === "load");
  const lastLoad = () => loadsOf(panel).at(-1);
  const nextLoad = async (p = panel) => {
    const count = loadsOf(p).length;
    await waitFor(() => loadsOf(p).length > count, 2000, "a load");
    return loadsOf(p).at(-1);
  };
  const count = (data, text) => Buffer.from(data).toString("latin1").split(text).length - 1;
  let requestId = 0;
  /** Sends an edit as the webview does. Returns its uid, or null. */
  const edit = async (request, base = lastLoad().comments.base) => {
    const id = ++requestId;
    panel.receive({ type: "editComment", requestId: id, base, edit: request });
    const result = await waitFor(
      () => panel.webview.posted.find((m) => m.type === "editResult" && m.requestId === id),
      2000,
      "the result of the edit",
    );
    return result.uid;
  };
  /** Makes an edit and waits for the load that shows it. */
  const editAndLoad = async (request) => {
    const loaded = nextLoad();
    const uid = await edit(request);
    assert.ok(uid, `the edit ${JSON.stringify(request)}`);
    return { uid, change: changes.at(-1), load: await loaded };
  };
  const addNote = (text) => editAndLoad({ kind: "note", pageIndex: 0, x: 100, y: 600, text });
  const save = () => provider.saveCustomDocument(document);
  /** Holds the writes until the returned function is called, at the latest after the subtest. */
  let openWrites = () => undefined;
  const holdWrites = () => {
    let open;
    fs.writeGate = new Promise((resolve) => (open = resolve));
    openWrites = () => {
      fs.writeGate = undefined;
      open();
    };
    return openWrites;
  };
  // A failed subtest does not hold the saves of the next ones.
  t.afterEach(() => openWrites());
  const writeStarted = () => waitFor(() => fs.writing === 1, 1000, "the write");
  let backups = 0;
  /** A new document from a backup of `doc`, without an editor: it does not read the file. */
  const restoreFrom = async (doc) => {
    const destination = Uri.file(join(folder, `backup-${++backups}`));
    await provider.backupCustomDocument(doc, { destination });
    return openBackup(destination);
  };
  const openBackup = async (destination) => {
    const restored = await provider.openCustomDocument(Uri.file(file), { backupId: destination.toString() });
    disposables.push(restored);
    return restored;
  };
  /** Shows a document in a new editor and returns the editor and its first load. */
  const show = async (doc) => {
    const p = createPanel({ viewColumn: 2, active: false });
    disposables.push(p);
    provider.resolveCustomEditor(doc, p);
    p.receive({ type: "ready" });
    await waitFor(() => loadsOf(p).length === 1, 1000, "the load of the editor");
    return { panel: p, load: loadsOf(p)[0] };
  };

  panel.receive({ type: "ready" });
  await waitFor(() => loadsOf(panel).length === 1, 1000, "the initial load");

  await t.test("a comment made during a save waits until VS Code has the answer to the save", async () => {
    await addNote("Saved.");
    const open = holdWrites();
    const saving = save();
    await writeStarted();
    const steps = changes.length;
    const loaded = nextLoad();
    const made = edit({ kind: "note", pageIndex: 0, x: 100, y: 500, text: "Made during the save." });
    await sleep(50);
    assert.equal(changes.length, steps, "no edit event during the save");
    open();
    await saving;
    assert.equal(changes.length, steps, "no edit event before VS Code has the answer");
    const disk = readFileSync(file);
    assert.deepEqual([count(disk, "(Saved.)"), count(disk, "(Made during the save.)")], [1, 0]);
    assert.ok(await made);
    assert.equal(changes.length, steps + 1);
    assert.equal(count((await loaded).data, "(Made during the save.)"), 1);
    await save();
    assert.equal(count(readFileSync(file), "(Made during the save.)"), 1, "the next save writes it");
  });

  await t.test("Undo during a save writes the file again", async () => {
    const { change } = await addNote("Undone during the save.");
    const writes = fs.writeCount;
    const open = holdWrites();
    const saving = save();
    await writeStarted();
    const loaded = nextLoad();
    change.undo();
    const load = await loaded;
    open();
    await saving;
    assert.equal(fs.writeCount - writes, 2);
    assert.equal(count(readFileSync(file), "(Undone during the save.)"), 0);
    assert.deepEqual(readFileSync(file), Buffer.from(load.data), "the file is what the editor shows");
  });

  await t.test("two saves do not write at the same time", async () => {
    await addNote("Two saves.");
    fs.maxWriting = 0;
    const writes = fs.writeCount;
    const open = holdWrites();
    const saves = [save(), save()];
    await writeStarted();
    await sleep(50);
    open();
    await Promise.all(saves);
    assert.equal(fs.maxWriting, 1);
    assert.equal(fs.writeCount - writes, 1, "the second save finds the file as written");
    assert.equal(count(readFileSync(file), "(Two saves.)"), 1);
  });

  await t.test("Revert brings back a saved comment that Undo removed, and the next save keeps it", async () => {
    const saved = await addNote("Saved, undone, reverted.");
    await save();
    const disk = readFileSync(file);
    let loaded = nextLoad();
    saved.change.undo();
    assert.equal(count((await loaded).data, "(Saved, undone, reverted.)"), 0);
    loaded = nextLoad();
    await provider.revertCustomDocument(document);
    assert.deepEqual(Buffer.from((await loaded).data), disk);
    await save();
    assert.deepEqual(readFileSync(file), disk);
    // VS Code is at the save after Revert: Undo removes the comment again.
    loaded = nextLoad();
    saved.change.undo();
    assert.equal(count((await loaded).data, "(Saved, undone, reverted.)"), 0);
    loaded = nextLoad();
    saved.change.redo();
    await loaded;
  });

  await t.test("a backup of a restored editor that has not read the file keeps the saved comments once", async () => {
    await addNote("Not saved.");
    const second = await restoreFrom(await restoreFrom(document));
    const { panel: secondPanel, load } = await show(second);
    assert.deepEqual(Buffer.from(load.data), Buffer.from(lastLoad().data));
    assert.equal(count(load.data, "(Saved.)"), 1);
    assert.equal(count(load.data, "(Not saved.)"), 1);
    const loaded = nextLoad(secondPanel);
    await provider.revertCustomDocument(second);
    assert.deepEqual(Buffer.from((await loaded).data), readFileSync(file), "Revert shows the file");
  });

  await t.test("backups of older versions, and edits in a backup that are not valid", async () => {
    const destination = Uri.file(join(folder, "backup-current"));
    await provider.backupCustomDocument(document, { destination });
    const current = JSON.parse(readFileSync(destination.fsPath, "utf8"));
    assert.equal(current.version, 3);
    const savedUids = current.saved.edits.map((e) => e.uid);
    const variants = {
      // Version 2: the uids of the saved edits.
      v2: { version: 2, edits: current.edits, saved: { uids: savedUids, written: current.saved.written, base: current.saved.base } },
      // Version 1: only the edits that are not saved.
      v1: { version: 1, edits: current.edits.filter((e) => !savedUids.includes(e.uid)) },
      invalid: { ...current, edits: [...current.edits, { kind: "note", uid: "bad" }, { kind: "delete", uid: "x", target: 5 }] },
    };
    for (const [name, backup] of Object.entries(variants)) {
      const path = Uri.file(join(folder, `backup-${name}`));
      writeFileSync(path.fsPath, JSON.stringify(backup));
      const warnings = vscode.window.warnings.length;
      const { load } = await show(await openBackup(path));
      if (name === "v1") {
        // Without the saved state, the file on disk is the base.
        const disk = readFileSync(file);
        assert.deepEqual(Buffer.from(load.data.subarray(0, disk.length)), disk);
        assert.deepEqual([count(load.data, "(Saved.)"), count(load.data, "(Not saved.)")], [1, 1]);
      } else {
        assert.deepEqual(Buffer.from(load.data), Buffer.from(lastLoad().data), name);
      }
      const messages = vscode.window.warnings.slice(warnings);
      if (name === "invalid") {
        assert.deepEqual(messages, ["PDF Live left out 2 changes of the comments of comments.pdf from the backup: they are not valid."]);
      } else {
        assert.deepEqual(messages, [], name);
      }
    }
  });

  await t.test("replies that are not saved keep their comments after a change on disk", async () => {
    await save();
    const note = await addNote("Saved note with a reply.");
    // The comment 14 0 R of the file, with a new text.
    await editAndLoad({ kind: "edit", target: { id: "14R" }, text: "Saved change.", authors: ["Dora"] });
    await save();
    await editAndLoad({ kind: "reply", target: { uid: note.uid }, text: "Reply to the saved note." });
    const reply = await editAndLoad({ kind: "reply", target: { id: "14R" }, text: "Reply to the changed comment." });

    // Another program adds to the file; the saved comments stay in it.
    const base = lastLoad().comments.base;
    const warnings = vscode.window.warnings.length;
    let loaded = nextLoad();
    writeFileSync(file, Buffer.concat([readFileSync(file), Buffer.from("% Another program.\n%%EOF\n")]));
    watcher.change.fire(Uri.file(file));
    let load = await loaded;
    assert.equal(load.comments.base, base + 1);
    assert.deepEqual(vscode.window.warnings.slice(warnings), [], "no edit is dropped");
    assert.equal(count(load.data, "(Reply to the saved note.)"), 1, "found by the name of the saved note");
    assert.equal(count(load.data, "(Reply to the changed comment.)"), 1, "found by the key of the comment as saved");

    // Undo and Redo hold the edit: Redo applies it to the new file too.
    loaded = nextLoad();
    reply.change.undo();
    assert.equal(count((await loaded).data, "(Reply to the changed comment.)"), 0);
    loaded = nextLoad();
    reply.change.redo();
    load = await loaded;
    assert.equal(count(load.data, "(Reply to the changed comment.)"), 1);
    assert.deepEqual(vscode.window.warnings.slice(warnings), []);
  });

  await t.test("a comment that the file cannot take is refused, without an Undo step", async () => {
    const steps = changes.length;
    assert.equal(await edit({ kind: "note", pageIndex: 99, x: 1, y: 1, text: "Not on a page." }), null);
    assert.equal(vscode.window.warnings.at(-1), "PDF Live cannot make this change of the comments: The page is not in the file.");
    assert.equal(changes.length, steps);
  });

  await t.test("Save As writes the comments that are not saved, and refuses a file that cannot be read", async () => {
    const copy = join(folder, "copy.pdf");
    await provider.saveCustomDocumentAs(document, Uri.file(copy));
    assert.deepEqual(readFileSync(copy), Buffer.from(lastLoad().data));

    await addNote("Kept for the next file.");
    const damaged = Buffer.from(original);
    const offset = original.lastIndexOf("startxref") + 10;
    damaged.fill("x", offset, original.indexOf("\n", offset));
    const loaded = nextLoad();
    writeFileSync(file, damaged);
    watcher.change.fire(Uri.file(file));
    assert.match((await loaded).comments.readOnly, /cannot be read/);
    const second = join(folder, "second.pdf");
    await assert.rejects(provider.saveCustomDocumentAs(document, Uri.file(second)), /cannot write the comments into comments\.pdf/);
    assert.equal(statSyncSafe(second), undefined, "nothing is written");
  });
});

test("comment edits: the keys of comments after changes on disk", async (t) => {
  const { PdfEditorProvider, PrintServer, annotationKeys } = await loadModule();
  const fixtures = join(root, "test", "fixtures");
  const original = readFileSync(join(fixtures, "comments.pdf"));
  // Carl's note is 14 0 R in comments.pdf and 15 0 R here; 14 0 R is a strikeout of Anna.
  const rebuilt = readFileSync(join(fixtures, "comments-classic.pdf"));
  const folder = mkdtempSync(join(tmpdir(), "pdf-live-test-"));
  const file = join(folder, "comments.pdf");
  writeFileSync(file, original);
  settings.values["pdfLive.comments.author"] = { globalValue: "Dora" };
  const printServer = new PrintServer(join(root, "dist", "webview"));
  const provider = new PdfEditorProvider(Uri.file(root), printServer);
  const changes = [];
  provider.onDidChangeCustomDocument((event) => changes.push(event));
  const document = provider.openCustomDocument(Uri.file(file));
  const watcher = watchers.at(-1);
  const panel = createPanel();
  provider.resolveCustomEditor(document, panel);
  const disposables = [panel, document];
  t.after(() => {
    for (const d of disposables) {
      d.dispose();
    }
    printServer.dispose();
    vscode.window.warningAnswer = undefined;
    delete settings.values["pdfLive.comments.author"];
    rmSync(folder, { recursive: true, force: true });
  });
  const loadsOf = (p) => p.webview.posted.filter((m) => m.type === "load");
  const lastLoad = () => loadsOf(panel).at(-1);
  const nextLoad = async (p = panel) => {
    const count = loadsOf(p).length;
    await waitFor(() => loadsOf(p).length > count, 2000, "a load");
    return loadsOf(p).at(-1);
  };
  let requestId = 0;
  const editAndLoad = async (request) => {
    const loaded = nextLoad();
    const id = ++requestId;
    panel.receive({ type: "editComment", requestId: id, base: lastLoad().comments.base, edit: request });
    const result = await waitFor(
      () => panel.webview.posted.find((m) => m.type === "editResult" && m.requestId === id),
      2000,
      "the result of the edit",
    );
    assert.ok(result.uid, `the edit ${JSON.stringify(request)}`);
    return { uid: result.uid, change: changes.at(-1), load: await loaded };
  };
  /** Changes the file as another program does: the saved comments stay in it. */
  const changeOnDisk = async (data = Buffer.concat([readFileSync(file), Buffer.from("% Another program.\n%%EOF\n")])) => {
    const loaded = nextLoad();
    writeFileSync(file, data);
    watcher.change.fire(Uri.file(file));
    return loaded;
  };
  const keysOf = (load) => [...annotationKeys(load.data).values()];
  const carl = (text) => JSON.stringify(["Text", "", "Carl", text]);
  const strikeout = JSON.stringify(["StrikeOut", "", "Anna", ""]);
  const replies = (load, text) => Buffer.from(load.data).toString("latin1").split(`(${text})`).length - 1;

  panel.receive({ type: "ready" });
  await waitFor(() => loadsOf(panel).length === 1, 1000, "the initial load");

  await t.test("an edit keeps its comment after Undo and Redo across two new builds", async () => {
    vscode.window.warningAnswer = "Change";
    const edit = await editAndLoad({ kind: "edit", target: { id: "14R" }, text: "Changed by E.", authors: ["Carl"] });
    vscode.window.warningAnswer = undefined;
    assert.ok(keysOf(await changeOnDisk(rebuilt)).includes(carl("Changed by E.")), "found by its key in the new build");
    let loaded = nextLoad();
    edit.change.undo();
    await loaded;
    await editAndLoad({ kind: "note", pageIndex: 0, x: 100, y: 600, text: "Saved note." });
    await provider.saveCustomDocument(document);
    loaded = nextLoad();
    edit.change.redo();
    await loaded;
    // The ID of the edit, 14 0 R, is the strikeout in this file.
    const keys = keysOf(await changeOnDisk());
    assert.ok(keys.includes(carl("Changed by E.")), "the edit changes the note of Carl");
    assert.ok(keys.includes(strikeout), "and not the strikeout");
  });

  await t.test("a restored editor whose file changed since the save keeps a reply to a comment that the save changed", async () => {
    await provider.saveCustomDocument(document);
    // The base still has the note of Carl with its old text: the reply names that.
    const reply = await editAndLoad({ kind: "reply", target: { id: "15R" }, text: "A reply to E." });
    const destination = Uri.file(join(folder, "backup"));
    await provider.backupCustomDocument(document, { destination });
    const restored = await provider.openCustomDocument(Uri.file(file), { backupId: destination.toString() });
    disposables.push(restored);
    writeFileSync(file, Buffer.concat([readFileSync(file), Buffer.from("% Another program.\n%%EOF\n")]));
    const restoredPanel = createPanel({ viewColumn: 2, active: false });
    disposables.push(restoredPanel);
    provider.resolveCustomEditor(restored, restoredPanel);
    const warnings = vscode.window.warnings.length;
    restoredPanel.receive({ type: "ready" });
    await waitFor(() => loadsOf(restoredPanel).length === 1, 1000, "the load of the restored editor");
    assert.equal(replies(loadsOf(restoredPanel)[0], "A reply to E."), 1);
    assert.deepEqual(vscode.window.warnings.slice(warnings), []);

    // In the first editor: Undo of the reply, the change on disk, and Redo.
    let loaded = nextLoad();
    reply.change.undo();
    await loaded;
    await changeOnDisk(readFileSync(file));
    loaded = nextLoad();
    reply.change.redo();
    assert.equal(replies(await loaded, "A reply to E."), 1, "Redo of an edit that Undo removed before the change");
    assert.deepEqual(vscode.window.warnings.slice(warnings), []);
  });
});

function statSyncSafe(path) {
  try {
    return statSync(path);
  } catch {
    return undefined;
  }
}

test("the browser saves the printed document with its file name", async (t) => {
  const { PrintServer, inlineDisposition } = await loadModule();
  assert.equal(inlineDisposition("a.pdf"), "inline; filename=\"a.pdf\"; filename*=UTF-8''a.pdf");
  assert.equal(
    inlineDisposition('Über "100%" (v2).pdf'),
    "inline; filename=\"_ber _100__ (v2).pdf\"; filename*=UTF-8''%C3%9Cber%20%22100%25%22%20%28v2%29.pdf",
  );
  // A lone surrogate, possible in a Windows file name.
  const loneSurrogate = "a\uD800b.pdf";
  assert.equal(inlineDisposition(loneSurrogate), "inline; filename=\"a_b.pdf\"; filename*=UTF-8''a%EF%BF%BDb.pdf");
  assert.equal(inlineDisposition("\uD83D\uDE00.pdf"), "inline; filename=\"__.pdf\"; filename*=UTF-8''%F0%9F%98%80.pdf", "a pair is a character");
  const server = new PrintServer(join(root, "dist", "webview"));
  t.after(() => server.dispose());
  const url = await server.add({ data: new Uint8Array(pdfA), title: loneSurrogate, source: "file:///a.pdf" });
  assert.equal((await fetch(new URL("document.pdf", url))).status, 200);
  assert.equal((await fetch(url)).status, 200);
});

test("print server answers a malformed request", async (t) => {
  const { PrintServer } = await loadModule();
  const server = new PrintServer(join(root, "dist", "webview"));
  t.after(() => server.dispose());
  const url = await server.add({ data: new Uint8Array(pdfA), title: "a.pdf", source: "file:///a.pdf" });
  const answer = await rawRequest(url, "GET http://[ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
  assert.match(answer, /^HTTP\/1\.1 400 /);
  assert.equal((await fetch(url)).status, 200, "the server still works");
});

test("print server stopped while it starts does not stay open", async () => {
  const { PrintServer } = await loadModule();
  const servers = () => process.getActiveResourcesInfo().filter((name) => name === "TCPServerWrap").length;
  const before = servers();
  const server = new PrintServer(join(root, "dist", "webview"));
  const adding = server.add({ data: new Uint8Array(pdfA), title: "a.pdf", source: "file:///a.pdf" });
  server.dispose();
  await assert.rejects(adding);
  await sleep(50);
  assert.equal(servers(), before, "no server listens");
});

test("print server finds the user of a connection", async () => {
  const { clientSocketUid } = await loadModule();
  const line = (local, remote, state, uid, inode) =>
    `   0: ${local} ${remote} ${state} 00000000:00000000 00:00000000 00000000 ${uid} 0 ${inode} 1 0 20 4 30 10 -1`;
  const mapped = "0000000000000000FFFF0000"; // ::ffff: in /proc/net/tcp6
  const table = [
    "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
    line("0100007F:1F90", "00000000:0000", "0A", 1000, 1), // the server listens on 127.0.0.1:8080
    line("0100007F:1F90", "0100007F:D431", "01", 1000, 2), // its end of a connection
    line("0100007F:D431", "0100007F:1F90", "01", 1001, 3), // the client end
    line(`${mapped}0100007F:D432`, `${mapped}0100007F:1F90`, "01", 1002, 4), // an IPv6 client socket
    line("0200007F:D433", "0100007F:1F90", "01", 1003, 5), // a client on 127.0.0.2
    line("0100007F:D434", "0100007F:1F90", "06", 0, 0), // TIME_WAIT: no process has the socket
  ].join("\n");
  const server = { address: "127.0.0.1", port: 8080 };
  const uid = (address, port) => clientSocketUid(table, { address, port }, server, true);
  assert.equal(uid("127.0.0.1", 0xd431), 1001);
  assert.equal(uid("127.0.0.1", 0xd432), 1002, "IPv6 socket: the server sees 127.0.0.1");
  assert.equal(uid("127.0.0.2", 0xd433), 1003, "another loopback address");
  assert.equal(uid("127.0.0.1", 0xd433), undefined, "the address and the port must match");
  assert.equal(uid("127.0.0.1", 0xd434), undefined, "closed client socket");
  assert.equal(uid("127.0.0.1", 0xd435), undefined);
  assert.equal(clientSocketUid("", { address: "127.0.0.1", port: 0xd431 }, server, true), undefined);
  assert.equal(clientSocketUid(table, { address: "::1", port: 0xd431 }, server, true), undefined);
  const bigEndian = line("7F000001:D431", "7F000001:1F90", "01", 1001, 3);
  assert.equal(clientSocketUid(bigEndian, { address: "127.0.0.1", port: 0xd431 }, server, false), 1001);
});

test("print server accepts only the user of VS Code", async () => {
  const { userRefusal } = await loadModule();
  assert.equal(userRefusal(1000, 1000), undefined);
  assert.match(userRefusal(1001, 1000), /another user of the computer \(user ID 1001\)/);
  assert.match(userRefusal(0, 1000), /another user/, "root too, for example a port forwarder that runs as root");
  assert.match(userRefusal(undefined, 1000), /cannot tell which user/, "a connection whose user is not known");
});

test("print server answers the user of VS Code over each loopback route", async (t) => {
  if (process.platform !== "linux") {
    t.skip("the server checks the user on Linux only");
    return;
  }
  const { PrintServer } = await loadModule();
  const server = new PrintServer(join(root, "dist", "webview"));
  t.after(() => server.dispose());
  const url = await server.add({ data: new Uint8Array(pdfA), title: "a.pdf", source: "file:///a.pdf" });
  // Each route finds the client socket in /proc/net/tcp or /proc/net/tcp6,
  // or else the server refuses the connection.
  const routes = [{ host: "127.0.0.1" }, { host: "::ffff:127.0.0.1" }, { host: "127.0.0.1", localAddress: "127.0.0.2" }];
  for (const options of routes) {
    assert.equal((await getFrom(url, options)).status, 200, JSON.stringify(options));
  }
  // VS Code as another user: the server refuses the connections of this one.
  const getuid = process.getuid;
  process.getuid = () => getuid() + 1;
  try {
    for (const options of routes) {
      const { status, text } = await getFrom(url, options);
      assert.equal(status, 403, JSON.stringify(options));
      assert.match(text, new RegExp(`another user of the computer \\(user ID ${getuid()}\\)`));
    }
  } finally {
    process.getuid = getuid;
  }
});

test("a new print of a file replaces the older print job of the file", async (t) => {
  const { PrintServer } = await loadModule();
  const server = new PrintServer(join(root, "dist", "webview"));
  t.after(() => server.dispose());
  const status = async (url) => {
    const response = await fetch(url);
    await response.arrayBuffer();
    return response.status;
  };
  const statuses = (urls) => Promise.all(urls.map(status));
  // Two files with the same name in different folders.
  const a = { data: new Uint8Array(pdfA), title: "a.pdf", source: "file:///one/a.pdf" };
  const b = { data: new Uint8Array(pdfA), title: "a.pdf", source: "file:///two/a.pdf" };
  const urls = [await server.add(a), await server.add(b)];
  assert.deepEqual(await statuses(urls), [200, 200], "one job per file");
  urls.push(await server.add(a));
  assert.deepEqual(await statuses(urls), [404, 200, 200], "the new job of a file replaces its older job");
});

test("print server removes idle jobs and then stops", async (t) => {
  const { PrintServer } = await loadModule();
  const idleMs = 1000;
  const server = new PrintServer(join(root, "dist", "webview"), { idleMs });
  t.after(() => server.dispose());
  const job = (source) => ({ data: new Uint8Array(pdfA), title: "a.pdf", source });
  const first = await server.add(job("file:///a.pdf"));
  const second = await server.add(job("file:///b.pdf"));
  assert.equal(new URL(second).port, new URL(first).port, "one server for all jobs");
  assert.notEqual(second, first);

  // Requests keep the second job, until the first job has been idle for
  // longer than idleMs. A timer fires after all timers that are due before
  // it, so the waits below do not depend on the speed of the computer.
  const end = Date.now() + idleMs + 200;
  while (Date.now() < end) {
    assert.equal((await fetch(second)).status, 200, "a request keeps the job");
    await sleep(100);
  }
  assert.equal((await fetch(first)).status, 404, "the first job expired");
  await sleep(idleMs + 200);
  await assert.rejects(fetch(second), "the server stops without jobs");

  const third = await server.add(job("file:///a.pdf"));
  assert.equal((await fetch(third)).status, 200, "the server starts again");
  assert.equal(new URL(third).port, new URL(first).port, "on the same port: no new port forwarding in a remote window");
  server.dispose();
  await assert.rejects(fetch(third));
});
