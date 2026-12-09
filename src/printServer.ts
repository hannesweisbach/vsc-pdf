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
import type { AddressInfo, Socket } from "node:net";
import { endianness } from "node:os";
import { join } from "node:path";

/** A document to print. */
export interface PrintDocument {
  /** The bytes of the document, with the values of the form fields. */
  data: Uint8Array;
  /** File name: the title of the print page, and the name to save the document with. */
  title: string;
  /**
   * The file of the document, for example its URI. A new job of the same
   * file replaces the older job, so that the server keeps one copy of each
   * file.
   */
  source: string;
}

interface Job {
  html: string;
  data: Uint8Array;
  title: string;
  source: string;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** The server has sent the document: the browser has it. */
  served: boolean;
}

/** Limits of the jobs, see the constants of the same name. */
export interface PrintServerOptions {
  idleMs?: number;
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
 * On Linux, it refuses connections from other users of the computer (see
 * refusal()). The server stops when it has no jobs.
 */
export class PrintServer {
  private readonly jobs = new Map<string, Job>();
  private server: Server | undefined;
  private listening: Promise<number> | undefined;
  /**
   * Port of the last server. A new server uses it again if it can, so that
   * VS Code does not forward one more port in a remote window.
   */
  private port = 0;
  /** Why the server refuses a connection, per connection. See refusal(). */
  private readonly clients = new WeakMap<Socket, Promise<string | undefined>>();

  private readonly idleMs: number;

  /** @param assetRoot Path of dist/webview, which contains print.js. */
  constructor(
    private readonly assetRoot: string,
    { idleMs = JOB_IDLE_MS }: PrintServerOptions = {},
  ) {
    this.idleMs = idleMs;
  }

  /**
   * Adds a job and returns the URL of its print page. The job replaces the
   * older job of the same file, if there is one: the print page of the older
   * job expires.
   */
  async add(document: PrintDocument): Promise<string> {
    const key = randomBytes(24).toString("base64url");
    // Add the job before the server starts, so that the expiry of another
    // job cannot stop the server in between.
    const { title, data, source } = document;
    this.jobs.set(key, { html: printPageHtml(title), data, title, source, timer: undefined, served: false });
    this.touch(key);
    let port: number;
    try {
      port = await this.listen();
    } catch (error) {
      this.remove(key);
      throw error;
    }
    // Only now: if the server cannot start, the older job stays.
    for (const [other, job] of this.jobs) {
      if (other !== key && job.source === source) {
        this.remove(other);
      }
    }
    return `http://127.0.0.1:${port}/${key}/`;
  }

  /** Removes the job of a print page, for example if the browser did not open it. */
  removePage(url: string): void {
    const key = /^http:\/\/127\.0\.0\.1:\d+\/([\w-]+)\/$/.exec(url)?.[1];
    if (key !== undefined) {
      this.remove(key);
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
    if (!this.listening) {
      const listening = this.start();
      this.listening = listening;
      listening.catch(() => {
        if (this.listening === listening) {
          this.listening = undefined;
        }
      });
    }
    return this.listening;
  }

  private async start(): Promise<number> {
    const server = createServer((request, response) => {
      this.handle(request, response).catch(() => {
        if (response.headersSent) {
          response.destroy();
        } else {
          send(response, 500, "text/plain; charset=utf-8", "The print server failed. Print the document again in VS Code.");
        }
      });
    });
    this.server = server;
    const stopped = () => this.server !== server;
    try {
      let port: number;
      try {
        port = await listenOn(server, this.port, stopped);
      } catch (error) {
        if (this.port === 0 || stopped()) {
          throw error;
        }
        // The port of the last server is taken.
        port = await listenOn(server, 0, stopped);
      }
      // For example, too many open files.
      server.on("error", () => {
        if (!stopped()) {
          this.stop();
        }
      });
      this.port = port;
      return port;
    } catch (error) {
      if (!stopped()) {
        this.server = undefined;
      }
      throw error;
    }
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

  /** Why the server refuses a connection, or undefined if it accepts it. See refusal(). */
  private clientRefusal(socket: Socket): Promise<string | undefined> {
    let check = this.clients.get(socket);
    if (!check) {
      check = refusal(socket);
      this.clients.set(socket, check);
    }
    return check;
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const refused = await this.clientRefusal(request.socket);
    if (refused !== undefined) {
      send(response, 403, "text/plain; charset=utf-8", `${refused} Only the user of VS Code can open the print page.`);
      return;
    }
    let pathname: string;
    try {
      // Not decoded: no valid path contains an escape sequence.
      pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    } catch {
      send(response, 400);
      return;
    }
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
      response.once("finish", () => (job.served = true));
      send(response, 200, "application/pdf", Buffer.from(job.data.buffer, job.data.byteOffset, job.data.byteLength), {
        "Content-Disposition": inlineDisposition(job.title),
      });
    } else if (path === "status") {
      // The print page cannot read a frame of another origin. With this, it
      // tells the PDF viewer of Firefox (which has the document) from an
      // error page of the browser.
      send(response, 200, "application/json", JSON.stringify({ served: job.served }));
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

/**
 * Starts the server on 127.0.0.1. The promise also settles when the server is
 * stopped while it starts. Node then does not call the listen callback (Node
 * 24), or calls it anyway (Node 18): then the server is closed again.
 */
function listenOn(server: Server, port: number, stopped: () => boolean): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("close", onClose);
      reject(error);
    };
    const onClose = () => {
      server.off("error", onError);
      reject(new Error("The print server was stopped."));
    };
    server.once("error", onError);
    server.once("close", onClose);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", onError);
      server.off("close", onClose);
      if (stopped()) {
        server.close();
        reject(new Error("The print server was stopped."));
      } else {
        resolve((server.address() as AddressInfo).port);
      }
    });
  });
}

/**
 * Why the server refuses a connection, or undefined if it accepts it. On
 * Linux, the server accepts only connections of the user of VS Code: other
 * users of the computer can read the key in the command line of the
 * browser. If it cannot tell the user of a connection, it refuses it too: a
 * print that fails is better than a document that another user reads. Other
 * systems do not show the user of a connection: there the server accepts
 * every connection.
 *
 * Every connection to 127.0.0.1 from this Linux computer has its client
 * socket in /proc/net/tcp, or, if the client has an IPv6 socket
 * (::ffff:127.0.0.1), in /proc/net/tcp6.
 */
async function refusal(socket: Socket): Promise<string | undefined> {
  if (process.platform !== "linux") {
    return undefined;
  }
  const { remoteAddress, remotePort, localAddress, localPort } = socket;
  let uid: number | undefined;
  if (remoteAddress !== undefined && remotePort !== undefined && localAddress !== undefined && localPort !== undefined) {
    const tables = await Promise.all(
      ["/proc/net/tcp", "/proc/net/tcp6"].map((file) => readFile(file, "latin1").catch(() => "")),
    );
    const client = { address: remoteAddress, port: remotePort };
    uid = clientSocketUid(tables.join("\n"), client, { address: localAddress, port: localPort });
  }
  return userRefusal(uid, process.getuid?.());
}

/**
 * Why the server refuses a connection of the user `uid` (undefined: not
 * known), or undefined if it accepts it. `own`: the user of VS Code.
 */
export function userRefusal(uid: number | undefined, own: number | undefined): string | undefined {
  if (uid === undefined || own === undefined) {
    return "The print server refused the connection: it cannot tell which user of the computer opened it.";
  }
  if (uid !== own) {
    return `The print server refused the connection: it comes from another user of the computer (user ID ${uid}).`;
  }
  return undefined;
}

/** Address and port of one end of a TCP connection. */
export interface Endpoint {
  address: string;
  port: number;
}

/**
 * Finds the client socket of an IPv4 connection in the text of
 * /proc/net/tcp and /proc/net/tcp6 and returns the user id of its owner.
 * undefined if no process has the socket.
 *
 * @param client The address and port of the client, as the server sees them.
 * @param server The address and port of the server.
 * @param littleEndian Byte order of the CPU: the tables show each 32-bit
 *   word of an address in it.
 */
export function clientSocketUid(
  table: string,
  client: Endpoint,
  server: Endpoint,
  littleEndian = endianness() === "LE",
): number | undefined {
  const clientIds = socketIds(client, littleEndian);
  const serverIds = socketIds(server, littleEndian);
  if (!clientIds || !serverIds) {
    return undefined;
  }
  for (const line of table.split("\n")) {
    // sl local_address rem_address st tx_queue:rx_queue tr:tm->when retrnsmt uid timeout inode ...
    const fields = line.trim().split(/\s+/);
    // Inode 0: no process has the socket (for example TIME_WAIT); the table
    // shows uid 0 for some of these sockets.
    if (clientIds.includes(fields[1]) && serverIds.includes(fields[2]) && fields[9] !== "0") {
      const uid = Number(fields[7]);
      return Number.isInteger(uid) ? uid : undefined;
    }
  }
  return undefined;
}

/**
 * The IPv4 end of a connection as /proc/net/tcp shows it (for example
 * "0100007F:1F90"), and as /proc/net/tcp6 shows it for an IPv6 socket
 * (::ffff:127.0.0.1). undefined for an address that is not IPv4.
 */
function socketIds({ address, port }: Endpoint, littleEndian: boolean): string[] | undefined {
  const match = /^(?:::ffff:)?(\d+)\.(\d+)\.(\d+)\.(\d+)$/i.exec(address);
  if (!match) {
    return undefined;
  }
  // Four bytes, one 32-bit word.
  const hex = (bytes: number[]) =>
    (littleEndian ? [...bytes].reverse() : bytes).map((b) => b.toString(16).toUpperCase().padStart(2, "0")).join("");
  const ipv4 = hex(match.slice(1).map(Number));
  const ipv6 = hex([0, 0, 0, 0]) + hex([0, 0, 0, 0]) + hex([0, 0, 0xff, 0xff]) + ipv4;
  const hexPort = port.toString(16).toUpperCase().padStart(4, "0");
  return [`${ipv4}:${hexPort}`, `${ipv6}:${hexPort}`];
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
  // A lone surrogate (possible in a Windows file name): encodeURIComponent()
  // cannot encode it.
  const wellFormed = fileName.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
  const ascii = wellFormed.replace(/[^\x20-\x7e]|["\\%]/g, "_");
  const encoded = encodeURIComponent(wellFormed).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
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
  "connect-src 'self'",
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
  #pr-print-note { display: none; }
  /* The browser prints this page instead of the document if the document has
     the keyboard focus at Ctrl+P (webview/print.ts). */
  @media print {
    #pr-bar, #pr-document { display: none; }
    #pr-print-note { display: block; margin: 2rem; font-size: 1.25rem; }
  }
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
<p id="pr-print-note">This would print the print page, not the document. Close this dialog, then press Ctrl+P again or click Print.</p>
</body>
</html>`;
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
