// Browser test of the print page in Firefox. The PDF viewer of Firefox has
// another origin than the print page, so the page cannot read the address of
// its frame; Chrome is different (test/webview.test.mjs). Firefox prints
// without a dialog into a PDF file here, so the test checks what Firefox
// prints.
//
//   npm run build && ./test/make-fixtures.sh
//   FIREFOX_PATH=/path/to/firefox node --test test/firefox.test.mjs
//
// Without FIREFOX_PATH, the test looks for an installed Firefox, and skips if
// there is none. Playwright needs a Firefox of its own, so the test controls
// Firefox through WebDriver BiDi.

import * as esbuild from "esbuild";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pdfA = readFileSync(join(root, "test", "fixtures", "doc-a.pdf"));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Time for an answer of Firefox to a WebDriver BiDi command. */
const CALL_TIMEOUT_MS = 30000;

function findFirefox() {
  if (process.env.FIREFOX_PATH) {
    return process.env.FIREFOX_PATH;
  }
  return ["/usr/bin/firefox", "/snap/bin/firefox", "/Applications/Firefox.app/Contents/MacOS/firefox"].find((path) =>
    existsSync(path),
  );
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

/** Number of pages of a PDF, or 0 if pdf.js cannot read it (for example while Firefox writes it). */
async function pageCount(file) {
  if (!existsSync(file)) {
    return 0;
  }
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({ data: new Uint8Array(readFileSync(file)), verbosity: 0 });
  try {
    return (await task.promise).numPages;
  } catch {
    return 0;
  } finally {
    await task.destroy();
  }
}

async function waitFor(predicate, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await predicate();
    if (value) {
      return value;
    }
    await sleep(200);
  }
  assert.fail(`timeout: ${what}`);
}

/** Starts Firefox headless with a new profile, and connects to it with WebDriver BiDi. */
async function launchFirefox(executable, profile, output) {
  writeFileSync(
    join(profile, "user.js"),
    [
      // print() prints at once into a PDF file, without a dialog.
      'user_pref("print.always_print_silent", true);',
      'user_pref("print_printer", "Mozilla Save to PDF");',
      'user_pref("print.printer_Mozilla_Save_to_PDF.print_to_file", true);',
      `user_pref("print.printer_Mozilla_Save_to_PDF.print_to_filename", ${JSON.stringify(output)});`,
      'user_pref("print.show_print_progress", false);',
    ].join("\n"),
  );
  const port = 9200 + Math.floor(Math.random() * 700);
  const child = spawn(executable, ["--headless", "--no-remote", "--profile", profile, `--remote-debugging-port=${port}`], {
    stdio: "ignore",
  });
  // kill() fails for a Firefox of a Snap package: browser.close stops it.
  child.on("error", () => {});
  const exited = new Promise((resolve) => child.once("exit", resolve));
  let socket;
  let nextId = 1;
  /** Answer handlers of the commands sent, by command ID. */
  const pending = new Map();
  /** Sends a WebDriver BiDi command. Rejects if Firefox does not answer in time. */
  const call = (method, params = {}, timeout = CALL_TIMEOUT_MS) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method}: no answer from Firefox`));
      }, timeout);
      pending.set(id, (message) => {
        clearTimeout(timer);
        pending.delete(id);
        if (message.type === "error") {
          reject(new Error(`${method}: ${message.message}`));
        } else {
          resolve(message.result);
        }
      });
      socket.send(JSON.stringify({ id, method, params }));
    });
  /** Stops Firefox. Throws if it does not stop: then its profile stays. */
  const stop = async () => {
    if (socket && socket.readyState === socket.OPEN) {
      await call("browser.close", {}, 5000).catch(() => {});
      socket.close();
    }
    child.kill();
    await Promise.race([exited, sleep(5000)]);
    if (child.exitCode === null && child.signalCode === null) {
      // Else the running Firefox keeps the tests from ending.
      child.unref();
      throw new Error(`Firefox (process ID ${child.pid}) did not stop. Close it, then delete ${profile}.`);
    }
  };
  try {
    for (let i = 0; i < 100 && !socket && child.exitCode === null; i++) {
      await sleep(300);
      try {
        const candidate = new WebSocket(`ws://127.0.0.1:${port}/session`);
        await new Promise((resolve, reject) => {
          candidate.onopen = resolve;
          candidate.onerror = reject;
        });
        socket = candidate;
      } catch {
        // Firefox is not listening yet.
      }
    }
    if (!socket) {
      throw new Error("Firefox does not accept WebDriver BiDi connections.");
    }
    socket.onmessage = (event) => {
      const message = JSON.parse(event.data);
      pending.get(message.id)?.(message);
    };
    socket.onclose = () => {
      for (const answer of [...pending.values()]) {
        answer({ type: "error", message: "Firefox has closed the connection" });
      }
    };
    await call("session.new", { capabilities: {} });
    const context = (await call("browsingContext.getTree")).contexts[0].context;
    return {
      navigate: (url) => call("browsingContext.navigate", { context, url, wait: "complete" }),
      /** The value of a JavaScript expression in the page (a string, number or boolean). */
      evaluate: async (expression) =>
        (await call("script.evaluate", { expression, target: { context }, awaitPromise: true })).result?.value,
      close: stop,
    };
  } catch (error) {
    try {
      await stop();
    } catch (stopError) {
      throw new Error(`${error.message} ${stopError.message}`, { cause: error });
    }
    throw error;
  }
}

test("the print page prints the document in Firefox", async (t) => {
  const executable = findFirefox();
  if (!executable) {
    t.skip("no Firefox: set FIREFOX_PATH");
    return;
  }
  assert.ok(existsSync(join(root, "dist", "webview", "print.js")), "run `npm run build` first");
  // A Firefox of a Snap package can use folders in the home folder only.
  const snapFolder = join(homedir(), "snap", "firefox", "common");
  const folder = mkdtempSync(join(existsSync(snapFolder) ? snapFolder : tmpdir(), "pdf-live-test-"));
  const output = join(folder, "printed.pdf");
  let server;
  let firefox;
  t.after(async () => {
    server?.dispose();
    // Throws if Firefox does not stop: then its profile stays.
    await firefox?.close();
    // Firefox can still write into its profile while it stops.
    rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  const { PrintServer } = await loadPrintServer();
  server = new PrintServer(join(root, "dist", "webview"));
  // launchFirefox() stops Firefox itself if it fails.
  firefox = await launchFirefox(executable, folder, output);
  const pages = (await pageCount(join(root, "test", "fixtures", "doc-a.pdf"))) || assert.fail("fixture");
  const printsDocument = () => waitFor(async () => (await pageCount(output)) === pages, 30000, "the printed document");

  const url = await server.add({ data: new Uint8Array(pdfA), title: "doc-a.pdf", source: "file:///doc-a.pdf" });
  await firefox.navigate(url);
  await printsDocument();
  assert.equal(
    await firefox.evaluate('document.getElementById("pr-status").textContent'),
    "If the print dialog does not open, click Print.",
  );
  assert.equal(await firefox.evaluate('document.getElementById("pr-print").disabled'), false);
  const frameAddress = await firefox.evaluate(
    '(() => { try { return document.getElementById("pr-document").contentWindow.location.href; } catch (e) { return e.name; } })()',
  );
  assert.equal(frameAddress, "SecurityError", "the PDF viewer of Firefox has another origin");
  // With the keyboard focus in the frame, Ctrl+P would print the print page.
  await waitFor(
    async () => (await firefox.evaluate("document.activeElement?.id")) === "pr-print",
    5000,
    "the page has the keyboard focus after the print dialog",
  );

  // A second try: the Print button, and Ctrl+P outside the frame.
  rmSync(output);
  await firefox.evaluate('document.getElementById("pr-print").click()');
  await printsDocument();
  rmSync(output);
  const prevented = await firefox.evaluate(
    '!window.dispatchEvent(new KeyboardEvent("keydown", { key: "p", code: "KeyP", ctrlKey: true, cancelable: true }))',
  );
  assert.equal(prevented, true, "the page prints the document, not itself");
  await printsDocument();

  // A link in the document to another site. The CSP of the print page blocks
  // it, and Firefox keeps the document in the frame (Chrome shows an error
  // page, see test/webview.test.mjs): the page still prints the document.
  rmSync(output);
  const otherOrigin = new URL(url);
  otherOrigin.hostname = "localhost";
  const frame = 'document.getElementById("pr-document").contentWindow';
  const status = () => firefox.evaluate('document.getElementById("pr-status").textContent');
  await firefox.evaluate(`${frame}.location.href = ${JSON.stringify(otherOrigin.href)}`);
  await sleep(1000);
  assert.equal(await status(), "If the print dialog does not open, click Print.");
  await firefox.evaluate('document.getElementById("pr-print").click()');
  await printsDocument();

  // A relative link to a file that does not exist, then Back: the PDF viewer
  // of Firefox loads again, and the page prints the document again.
  await firefox.evaluate(`${frame}.location.href = ${JSON.stringify(new URL("other.pdf", url).href)}`);
  await waitFor(async () => /no longer shows the document/.test(await status()), 10000, "the frame has left the document");
  rmSync(output);
  await firefox.evaluate(`${frame}.history.back()`);
  await waitFor(async () => /click Print/.test(await status()), 10000, "the frame shows the document again");
  const again = await firefox.evaluate(
    '!window.dispatchEvent(new KeyboardEvent("keydown", { key: "p", code: "KeyP", ctrlKey: true, cancelable: true }))',
  );
  assert.equal(again, true, "the page prints the document, not itself");
  await printsDocument();
});

test("a network error in place of the document is not taken for the PDF viewer of Firefox", async (t) => {
  const executable = findFirefox();
  if (!executable) {
    t.skip("no Firefox: set FIREFOX_PATH");
    return;
  }
  const snapFolder = join(homedir(), "snap", "firefox", "common");
  const folder = mkdtempSync(join(existsSync(snapFolder) ? snapFolder : tmpdir(), "pdf-live-test-"));
  const output = join(folder, "printed.pdf");
  let server;
  let firefox;
  t.after(async () => {
    server?.close();
    // Throws if Firefox does not stop: then its profile stays.
    await firefox?.close();
    rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  // A print page whose server drops the connection for the document, as a
  // server that stops or a remote tunnel that breaks.
  const { printPageHtml } = await loadPrintServer();
  const printJs = readFileSync(join(root, "dist", "webview", "print.js"));
  server = createServer((request, response) => {
    const path = request.url.replace(/^\/key\//, "");
    if (path === "") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(printPageHtml("test.pdf"));
    } else if (path === "print.js") {
      response.writeHead(200, { "Content-Type": "text/javascript" }).end(printJs);
    } else if (path === "status") {
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ served: false }));
    } else {
      request.socket.destroy();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  firefox = await launchFirefox(executable, folder, output);
  await firefox.navigate(`http://127.0.0.1:${server.address().port}/key/`);
  // Firefox fires no load event for its error page: the page tells after a while.
  await waitFor(
    async () => /could not load it/.test(await firefox.evaluate('document.getElementById("pr-status").textContent')),
    15000,
    "the message that the browser could not load the document",
  );
  assert.equal(
    await firefox.evaluate('!window.dispatchEvent(new KeyboardEvent("keydown", { key: "p", code: "KeyP", ctrlKey: true, cancelable: true }))'),
    false,
    "not prevented: the key keeps its function in the browser",
  );
  assert.match(await firefox.evaluate('document.getElementById("pr-status").textContent'), /could not load it/);
  await sleep(2000);
  assert.equal(existsSync(output), false, "nothing printed");
});
