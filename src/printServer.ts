/**
 * Local HTTP server for the print page.
 *
 * A webview cannot print: the sandbox of its frame does not have the flag
 * "allow-modals", so the browser ignores window.print(). The extension
 * therefore opens a print page in the system browser. The print page shows
 * the document in a frame, in the PDF viewer of the browser, and opens the
 * print dialog of that frame (webview/print.ts). Thus the browser prints the
 * PDF itself, with the text and lines of the PDF.
 *
 * This module does not import "vscode", so the tests can run the server
 * without VS Code.
 */
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

/** A document to print. */
export interface PrintDocument {
  /** The bytes of the document, with the values of the form fields. */
  data: Uint8Array;
  /** File name: the title of the print page, and the name to save the document with. */
  title: string;
}

interface Job {
  html: string;
  data: Uint8Array;
  title: string;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/**
 * Time without a request after which a job is removed. The PDF viewer of the
 * browser loads the document one time; it does not need the job to print it
 * again.
 */
const JOB_IDLE_MS = 10 * 60 * 1000;

const EXPIRED = "This print page has expired. Print the document again in VS Code.";

/**
 * Serves one print page per print job at http://127.0.0.1:<port>/<key>/.
 * The key is random, and the server listens on the loopback interface only.
 * The server stops when it has no jobs.
 */
export class PrintServer {
  private readonly jobs = new Map<string, Job>();
  private server: Server | undefined;
  private listening: Promise<number> | undefined;

  /**
   * @param assetRoot Path of dist/webview, which contains print.js.
   * @param idleMs Time without a request after which a job is removed.
   */
  constructor(
    private readonly assetRoot: string,
    private readonly idleMs = JOB_IDLE_MS,
  ) {}

  /** Adds a job and returns the URL of its print page. */
  async add(document: PrintDocument): Promise<string> {
    const key = randomBytes(24).toString("base64url");
    // Add the job before the server starts, so that the expiry of another
    // job cannot stop the server in between.
    this.jobs.set(key, { html: printPageHtml(document.title), data: document.data, title: document.title, timer: undefined });
    this.touch(key);
    try {
      const port = await this.listen();
      return `http://127.0.0.1:${port}/${key}/`;
    } catch (error) {
      this.remove(key);
      throw error;
    }
  }

  dispose(): void {
    for (const job of this.jobs.values()) {
      clearTimeout(job.timer);
    }
    this.jobs.clear();
    this.stop();
  }

  private listen(): Promise<number> {
    this.listening ??= new Promise<number>((resolve, reject) => {
      const server = createServer((request, response) => void this.handle(request, response));
      this.server = server;
      server.once("error", (error) => {
        if (this.server === server) {
          this.server = undefined;
          this.listening = undefined;
        }
        reject(error);
      });
      server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
    });
    return this.listening;
  }

  private stop(): void {
    const server = this.server;
    this.server = undefined;
    this.listening = undefined;
    if (server) {
      server.close();
      server.closeAllConnections();
    }
  }

  private touch(key: string): void {
    const job = this.jobs.get(key);
    if (job) {
      clearTimeout(job.timer);
      job.timer = setTimeout(() => this.remove(key), this.idleMs);
      job.timer.unref?.();
    }
  }

  private remove(key: string): void {
    const job = this.jobs.get(key);
    if (job) {
      clearTimeout(job.timer);
      this.jobs.delete(key);
    }
    if (this.jobs.size === 0) {
      this.stop();
    }
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    // Not decoded: no valid path contains an escape sequence.
    const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    const match = /^\/([\w-]+)\/(.*)$/.exec(pathname);
    const key = match?.[1];
    const path = match?.[2];
    if (request.method !== "GET" || key === undefined || path === undefined) {
      send(response, 404);
      return;
    }
    const job = this.jobs.get(key);
    if (!job) {
      send(response, 404, "text/plain; charset=utf-8", EXPIRED);
      return;
    }
    this.touch(key);

    if (path === "") {
      send(response, 200, "text/html; charset=utf-8", job.html, {
        "Content-Security-Policy": PAGE_CSP,
      });
    } else if (path === "document.pdf") {
      send(response, 200, "application/pdf", Buffer.from(job.data.buffer, job.data.byteOffset, job.data.byteLength), {
        "Content-Disposition": inlineDisposition(job.title),
      });
    } else if (path === "print.js") {
      let script: Buffer;
      try {
        script = await readFile(join(this.assetRoot, "print.js"));
      } catch {
        send(response, 404);
        return;
      }
      send(response, 200, "text/javascript", script);
    } else {
      send(response, 404);
    }
  }
}

function send(
  response: ServerResponse,
  status: number,
  type = "text/plain; charset=utf-8",
  body: string | Buffer = "",
  headers: Record<string, string> = {},
): void {
  response.writeHead(status, {
    "Content-Type": type,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Resource-Policy": "same-origin",
    ...headers,
  });
  response.end(body);
}

/**
 * Content-Disposition of the document: show it in the browser, and save it
 * with its file name. "filename" is for browsers that do not read "filename*".
 */
export function inlineDisposition(fileName: string): string {
  const ascii = fileName.replace(/[^\x20-\x7e]|["\\%]/g, "_");
  const encoded = encodeURIComponent(fileName).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `inline; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/**
 * Content Security Policy of the print page. The frame shows the document,
 * which has no CSP: a CSP would stop the PDF viewer of some browsers.
 */
const PAGE_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "frame-src 'self'",
  "img-src data:",
  "style-src 'unsafe-inline'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

/** HTML of the print page. The script is webview/print.ts. */
export function printPageHtml(fileName: string): string {
  const title = escapeHtml(fileName);
  return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="referrer" content="no-referrer">
<link rel="icon" href="data:,">
<title>${title}</title>
<style>
  :root { color-scheme: light dark; font: 14px system-ui, sans-serif; }
  html, body { margin: 0; height: 100%; }
  body { display: flex; flex-direction: column; }
  #pr-bar { display: flex; align-items: center; gap: 1rem; padding: 0.5rem 1rem; border-bottom: 1px solid #8886; }
  #pr-title { font-weight: 600; overflow-wrap: anywhere; }
  #pr-status { flex: 1; margin: 0; }
  #pr-status.pr-error { color: #d13438; }
  #pr-print { font: inherit; padding: 0.25rem 1rem; }
  #pr-document { flex: 1; width: 100%; border: 0; }
  @media print { #pr-bar { display: none; } }
</style>
<script type="module" src="print.js"></script>
</head>
<body>
<header id="pr-bar">
  <span id="pr-title">${title}</span>
  <p id="pr-status" role="status">Loading the document…</p>
  <button id="pr-print" type="button" disabled>Print</button>
</header>
<iframe id="pr-document" src="document.pdf" title="${title}"></iframe>
</body>
</html>`;
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
