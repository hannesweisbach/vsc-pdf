import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import { commentAuthor, type EditRequest } from "./commentEditing";
import type { DocumentContent, PdfDocument } from "./pdfDocument";
import type { PrintServer } from "./printServer";
import { buildWebviewHtml } from "./webviewHtml";

/**
 * Why the extension sends the file to the webview. "edit": the comment edits
 * changed, the file did not.
 */
type LoadReason = "initial" | "change" | "edit" | "manual" | "retry";

/** Messages from the webview, see webview/main.ts. */
type WebviewMessage =
  | { type: "ready" }
  | { type: "loaded"; id: number }
  | { type: "loadFailed"; id: number; message: string; passwordCancelled: boolean }
  | { type: "passwordRequest"; id: number; incorrect: boolean }
  | { type: "reload" }
  | { type: "openExternal"; url: string }
  | { type: "history"; canGoBack: boolean; canGoForward: boolean }
  | { type: "focus"; focused: boolean }
  | { type: "print"; data: Uint8Array }
  | { type: "moveComments"; side: Side }
  | { type: "editComment"; requestId: number; base: number; edit: EditRequest; save?: boolean };

/** A sidebar of the viewer. */
type Side = "left" | "right";

/** Makes a comment edit of the webview. Returns the uid of the edit, or null if it is not made. */
export type CommentEditor = (document: PdfDocument, request: EditRequest, base: number) => Promise<string | null>;

/** Whether the webview has positions for Back and Forward. */
export interface HistoryState {
  canGoBack: boolean;
  canGoForward: boolean;
}

/** Time between two checks of a file that does not end with %%EOF yet. */
const INCOMPLETE_RETRY_MS = 250;
/** Number of checks before an incomplete file is loaded anyway (5 s). */
const INCOMPLETE_RETRY_MAX = 20;
/** Time between two attempts after pdf.js could not parse the file. */
const FAILED_RETRY_MS = 1000;
const FAILED_RETRY_MAX = 3;
/**
 * Interval of the stat check while the panel is visible. It backs up the file
 * watcher, which can fail without an error, for example when the system limit
 * of inotify instances is reached or on some network file systems.
 */
const POLL_MS = 1000;

/**
 * The password prompts of all editors, one after the other: VS Code shows one
 * input box at a time, and a new one closes the open one. Two password
 * protected PDFs that VS Code restores side by side would close each other's
 * prompt.
 */
let passwordPrompts: Promise<void> = Promise.resolve();

/**
 * A reload for a stronger reason replaces a waiting reload for a weaker one,
 * not the other way round: "manual" reads the file even if its bytes did not
 * change, "change" does not, and "edit" does not read the file.
 */
const LOAD_PRIORITY: Record<LoadReason, number> = { edit: 0, change: 1, retry: 2, manual: 3, initial: 4 };

/**
 * Connects one webview panel to one PdfDocument: reads the file, sends the
 * bytes to the webview and sends them again when the file changes.
 */
export class PdfPreview {
  private readonly disposables: vscode.Disposable[] = [];
  private disposed = false;

  private readonly onDidChangeStateEmitter = new vscode.EventEmitter<void>();
  /** Fires when `history` or `focused` changes. */
  readonly onDidChangeState = this.onDidChangeStateEmitter.event;
  history: HistoryState = { canGoBack: false, canGoForward: false };
  /** The webview has the keyboard focus. */
  focused = false;
  private ready = false;
  /** A link fragment that arrived before the webview was ready. */
  private fragment: string | undefined;

  /** A change arrived while the panel was hidden. */
  private reloadPending = false;

  private reading = false;
  private readAgain: LoadReason | undefined;

  /** Closes the password prompt of this editor, waiting or open. */
  private passwordPrompt: vscode.CancellationTokenSource | undefined;

  private loadId = 0;
  /** The last content sent to the webview. */
  private sent: { id: number; hash: string; comments: string } | undefined;
  /** Stat of the last file content that was read, sent or not. */
  private seen: { mtime: number; size: number } | undefined;
  /** Last stat that the poll reported as a change. */
  private polled: { mtime: number; size: number } | undefined;
  private pollTimer: ReturnType<typeof setInterval> | undefined;

  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private incompleteChecks = 0;
  private failedLoads = 0;

  constructor(
    private readonly extensionUri: vscode.Uri,
    readonly document: PdfDocument,
    readonly panel: vscode.WebviewPanel,
    private readonly printServer: PrintServer,
    private readonly editComment: CommentEditor,
  ) {
    const webviewRoot = vscode.Uri.joinPath(extensionUri, "dist", "webview");
    panel.webview.options = { enableScripts: true, localResourceRoots: [webviewRoot] };
    panel.webview.html = this.getHtml(webviewRoot);
    this.updatePolling();

    this.disposables.push(
      panel.webview.onDidReceiveMessage((message: WebviewMessage) => void this.onMessage(message)),
      document.onDidChange(() => {
        this.incompleteChecks = 0;
        this.failedLoads = 0;
        void this.load("change");
      }),
      document.onDidDelete(() => this.post({ type: "fileDeleted" })),
      document.onDidChangeContent(() => void this.load("edit")),
      panel.onDidChangeViewState(() => {
        if (!panel.active && this.focused) {
          // A hidden webview does not always tell that it lost the focus.
          this.focused = false;
          this.onDidChangeStateEmitter.fire();
        } else if (panel.active) {
          // A webview that has kept the focus gets no focus event, so it is
          // asked. A webview that gets the focus later tells it then.
          this.post({ type: "checkFocus" });
        }
        this.updatePolling();
        if (panel.visible) {
          void this.onVisible();
        }
      }),
      panel.onDidDispose(() => this.dispose()),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration("pdfLive.comments.location")) {
          this.post({ type: "commentsLocation", side: commentsLocation() });
        }
        if (event.affectsConfiguration("pdfLive.comments.author")) {
          this.post({ type: "commentAuthor", author: commentAuthor() });
        }
      }),
    );
  }

  reload(): void {
    this.incompleteChecks = 0;
    this.failedLoads = 0;
    void this.load("manual");
  }

  toggleSidebar(): void {
    this.post({ type: "toggleSidebar" });
  }

  toggleComments(): void {
    this.post({ type: "toggleComments" });
  }

  navigate(direction: "back" | "forward"): void {
    this.post({ type: "navigate", direction });
  }

  /**
   * Shows the target of a link fragment, for example "page=5". See
   * PdfEditorProvider for links that VS Code opens.
   */
  showFragment(fragment: string): void {
    if (this.ready) {
      this.post({ type: "showFragment", fragment });
    } else {
      this.fragment = fragment;
    }
  }

  /** Asks the webview for the document on screen. It answers with a "print" message. */
  print(): void {
    this.post({ type: "print" });
  }

  private dispose(): void {
    this.disposed = true;
    this.passwordPrompt?.cancel();
    clearTimeout(this.retryTimer);
    this.updatePolling();
    for (const d of this.disposables) {
      d.dispose();
    }
    this.onDidChangeStateEmitter.dispose();
  }

  private post(message: unknown): void {
    if (!this.disposed) {
      void this.panel.webview.postMessage(message);
    }
  }

  private async onMessage(message: WebviewMessage): Promise<void> {
    switch (message.type) {
      case "ready":
        this.ready = true;
        // A change of the settings while the webview loaded did not reach it.
        this.post({ type: "commentsLocation", side: commentsLocation() });
        this.post({ type: "commentAuthor", author: commentAuthor() });
        if (this.fragment !== undefined) {
          // Before the first load, so that the target replaces the saved position.
          this.post({ type: "showFragment", fragment: this.fragment });
          this.fragment = undefined;
        }
        await this.load("initial");
        break;
      case "loaded":
        if (message.id === this.sent?.id) {
          this.failedLoads = 0;
        }
        break;
      case "loadFailed":
        if (message.passwordCancelled || !this.sent || message.id !== this.sent.id) {
          break;
        }
        if (this.failedLoads < FAILED_RETRY_MAX) {
          this.failedLoads++;
          this.scheduleRetry(FAILED_RETRY_MS);
        }
        break;
      case "passwordRequest":
        this.askPassword(message.id, message.incorrect);
        break;
      case "reload":
        this.reload();
        break;
      case "history":
        this.history = { canGoBack: message.canGoBack, canGoForward: message.canGoForward };
        this.onDidChangeStateEmitter.fire();
        break;
      case "focus":
        this.focused = message.focused === true;
        this.onDidChangeStateEmitter.fire();
        break;
      case "print":
        await this.openPrintPage(message);
        break;
      case "moveComments":
        await setCommentsLocation(message.side === "right" ? "right" : "left");
        break;
      case "editComment": {
        let uid: string | null = null;
        try {
          uid = await this.editComment(this.document, message.edit, message.base);
        } catch (error) {
          void vscode.window.showErrorMessage(`Cannot change the comments of ${this.fileName()}: ${String(error)}`);
        }
        this.post({ type: "editResult", requestId: message.requestId, applied: uid !== null, uid });
        if (uid !== null && message.save === true && this.panel.active) {
          // Ctrl+S in the text field of a comment: the webview keeps the key from VS Code.
          await vscode.commands.executeCommand("workbench.action.files.save");
        }
        break;
      }
      case "openExternal": {
        let uri: vscode.Uri;
        try {
          uri = vscode.Uri.parse(message.url, true);
        } catch {
          break; // Not a valid URI.
        }
        if (["http", "https", "mailto"].includes(uri.scheme)) {
          await vscode.env.openExternal(uri);
        }
        break;
      }
    }
  }

  /**
   * Opens the print page of the document in the browser. A webview cannot
   * open a print dialog, see src/printServer.ts.
   */
  private async openPrintPage(message: Extract<WebviewMessage, { type: "print" }>): Promise<void> {
    const name = this.fileName();
    if (!(message.data instanceof Uint8Array)) {
      void vscode.window.showErrorMessage(`Cannot print ${name}: the viewer sent no document.`);
      return;
    }
    try {
      const address = await this.printServer.add({
        data: message.data,
        title: name,
        source: this.document.uri.toString(),
      });
      // In a remote window, openExternal forwards the port to the local
      // computer itself. asExternalUri before it would forward the
      // forwarded port again.
      if (await vscode.env.openExternal(vscode.Uri.parse(address))) {
        vscode.window.setStatusBarMessage(`Opened ${name} in the browser for printing.`, 5000);
      } else if (!(await this.offerPrintAddress(name, vscode.Uri.parse(address)))) {
        // Nobody will open the page: free the memory of the document.
        this.printServer.removePage(address);
      }
    } catch (error) {
      void vscode.window.showErrorMessage(`Cannot print ${name}: ${String(error)}`);
    }
  }

  /**
   * The browser did not open: the user can open the print page by hand.
   * Returns whether the user has copied the address.
   */
  private async offerPrintAddress(name: string, url: vscode.Uri): Promise<boolean> {
    const copy = "Copy Address";
    const answer = await vscode.window.showWarningMessage(
      `The browser did not open the print page of ${name}. Copy its address and open it in a browser.`,
      copy,
    );
    if (answer !== copy) {
      return false;
    }
    // For use outside VS Code: forward the port in a remote window.
    const external = await vscode.env.asExternalUri(url);
    await vscode.env.clipboard.writeText(external.toString());
    return true;
  }

  /** Does a reload that was held back while the panel was hidden. */
  private async onVisible(): Promise<void> {
    if (this.reloadPending) {
      await this.load("change");
    } else {
      await this.poll();
    }
  }

  private updatePolling(): void {
    const poll = this.panel.visible && !this.disposed;
    if (poll && !this.pollTimer) {
      this.pollTimer = setInterval(() => void this.poll(), POLL_MS);
    } else if (!poll && this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
  }

  /**
   * Compares the file stat with the last content read. A difference goes to
   * PdfDocument like a watcher event, so both paths share one delay.
   */
  private async poll(): Promise<void> {
    if (!this.seen || this.reading || this.disposed) {
      return;
    }
    let stat: vscode.FileStat;
    try {
      stat = await vscode.workspace.fs.stat(this.document.uri);
    } catch {
      return; // Deleted: the watcher or the next read reports it.
    }
    const changed = stat.mtime !== this.seen.mtime || stat.size !== this.seen.size;
    const reported = stat.mtime === this.polled?.mtime && stat.size === this.polled?.size;
    if (changed && !reported) {
      this.polled = { mtime: stat.mtime, size: stat.size };
      this.document.checkForChange();
    }
  }

  private scheduleRetry(delay: number): void {
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => void this.load("retry"), delay);
  }

  private async load(reason: LoadReason): Promise<void> {
    if (!this.ready || this.disposed) {
      return;
    }
    if (reason !== "initial" && reason !== "manual" && !this.panel.visible) {
      // A hidden webview does not render (no animation frames), so the reload
      // is done when the panel becomes visible again.
      this.reloadPending = true;
      return;
    }
    if (this.reading) {
      if (!this.readAgain || LOAD_PRIORITY[reason] > LOAD_PRIORITY[this.readAgain]) {
        this.readAgain = reason;
      }
      return;
    }
    this.reading = true;
    this.reloadPending = false;
    clearTimeout(this.retryTimer);
    try {
      await this.readAndSend(reason);
    } finally {
      this.reading = false;
    }
    const again = this.readAgain;
    this.readAgain = undefined;
    if (again) {
      await this.load(again);
    }
  }

  private async readAndSend(reason: LoadReason): Promise<void> {
    const content = (reason === "edit" ? this.document.current() : undefined) ?? (await this.read(reason));
    if (!content || this.disposed) {
      return;
    }
    const comments = { base: content.base, uids: content.uids, readOnly: content.readOnly ?? null };
    const commentsKey = JSON.stringify(comments);
    if ((reason === "change" || reason === "edit") && content.hash === this.sent?.hash && commentsKey === this.sent.comments) {
      // Same bytes and comment information as the document on screen or on
      // its way there. A failed load is sent again with reason "retry", not
      // "change".
      return;
    }

    const id = ++this.loadId;
    this.sent = { id, hash: content.hash, comments: commentsKey };
    this.post({
      type: "load",
      id,
      // Copy into a new buffer: a Node Buffer can be a view into a larger pool.
      data: new Uint8Array(content.bytes),
      reload: reason !== "initial",
      comments,
    });
  }

  /** Reads the file. Returns undefined if the file cannot be read or is not complete yet. */
  private async read(reason: LoadReason): Promise<DocumentContent | undefined> {
    let stat: vscode.FileStat;
    let data: Uint8Array;
    const start = this.document.readStarted();
    try {
      stat = await vscode.workspace.fs.stat(this.document.uri);
      data = await vscode.workspace.fs.readFile(this.document.uri);
    } catch (error) {
      if (error instanceof vscode.FileSystemError && error.code === "FileNotFound") {
        this.post({ type: "fileDeleted" });
      } else {
        this.post({ type: "error", message: `Cannot read ${this.fileName()}: ${String(error)}` });
      }
      return undefined;
    }
    if (this.disposed) {
      return undefined;
    }
    this.seen = { mtime: stat.mtime, size: stat.size };

    // pdfTeX and other tools write the file in several steps. A file without
    // the %%EOF marker at the end is most likely incomplete. Loading it would
    // show a truncated document, so wait for the next write first.
    if (reason !== "initial" && reason !== "manual" && !endsWithEof(data)) {
      if (this.incompleteChecks < INCOMPLETE_RETRY_MAX) {
        this.incompleteChecks++;
        this.scheduleRetry(INCOMPLETE_RETRY_MS);
        return undefined;
      }
    }
    this.incompleteChecks = 0;
    return this.document.contentFor(data, start);
  }

  /**
   * Asks for the password of the document, after the prompts of other
   * editors. A new request of the webview replaces the request before it: its
   * document has gone, for example after a reload.
   */
  private askPassword(id: number, incorrect: boolean): void {
    this.passwordPrompt?.cancel();
    const prompt = new vscode.CancellationTokenSource();
    this.passwordPrompt = prompt;
    const ask = async () => {
      let password: string | undefined;
      if (!prompt.token.isCancellationRequested) {
        // The path tells files with the same name apart, also in other tabs.
        const path = vscode.workspace.asRelativePath(this.document.uri);
        password = await vscode.window.showInputBox(
          {
            title: this.fileName(),
            prompt: `${incorrect ? "Incorrect password. " : ""}Enter the password of ${path}.`,
            password: true,
            ignoreFocusOut: true,
          },
          prompt.token,
        );
      }
      if (this.passwordPrompt === prompt) {
        this.passwordPrompt = undefined;
      }
      prompt.dispose();
      // The webview ignores the answer to a replaced request.
      this.post({ type: "password", id, password: password ?? null });
    };
    const turn = passwordPrompts.then(ask);
    passwordPrompts = turn.catch(() => undefined);
  }

  private fileName(): string {
    const path = this.document.uri.path;
    return path.slice(path.lastIndexOf("/") + 1);
  }

  private getHtml(webviewRoot: vscode.Uri): string {
    const webview = this.panel.webview;
    const asset = (path: string) => webview.asWebviewUri(vscode.Uri.joinPath(webviewRoot, path)).toString();
    const nonce = randomBytes(16).toString("hex");
    const settings = vscode.workspace.getConfiguration("pdfLive");

    return buildWebviewHtml({
      cspSource: webview.cspSource,
      asset,
      nonce,
      title: this.fileName(),
      defaultZoom: settings.get<string>("defaultZoom", "auto"),
      commentsLocation: commentsLocation(),
    });
  }
}

/** The sidebar of the comments: the setting pdfLive.comments.location. */
function commentsLocation(): Side {
  return vscode.workspace.getConfiguration("pdfLive").get<string>("comments.location") === "right" ? "right" : "left";
}

/**
 * Changes the setting pdfLive.comments.location. Every viewer then gets the
 * message "commentsLocation". A value in the workspace settings takes
 * precedence over the user settings, so the value changes where it is set.
 */
async function setCommentsLocation(side: Side): Promise<void> {
  const settings = vscode.workspace.getConfiguration("pdfLive");
  const target =
    settings.inspect("comments.location")?.workspaceValue !== undefined
      ? vscode.ConfigurationTarget.Workspace
      : vscode.ConfigurationTarget.Global;
  try {
    await settings.update("comments.location", side, target);
  } catch (error) {
    void vscode.window.showErrorMessage(`Cannot move the comments: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** True if "%%EOF" occurs in the last 1024 bytes of the file. */
function endsWithEof(data: Uint8Array): boolean {
  const tail = Buffer.from(data.buffer, data.byteOffset, data.byteLength).subarray(Math.max(0, data.byteLength - 1024));
  return tail.includes("%%EOF", 0, "latin1");
}
