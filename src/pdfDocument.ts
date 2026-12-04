import * as vscode from "vscode";

/**
 * One PDF file on disk. The class watches the file and fires `onDidChange`
 * when the file exists again after it stopped changing for
 * `pdfLive.reloadDelay` milliseconds, or `onDidDelete` when it is gone.
 *
 * Several editor panels can show the same document. Each panel subscribes to
 * these events and reads the file itself.
 */
export class PdfDocument implements vscode.CustomDocument {
  private readonly onDidChangeEmitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.onDidChangeEmitter.event;

  private readonly onDidDeleteEmitter = new vscode.EventEmitter<void>();
  readonly onDidDelete = this.onDidDeleteEmitter.event;

  private readonly watcher: vscode.FileSystemWatcher;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(readonly uri: vscode.Uri) {
    // Watch the parent folder (not recursive) and compare the URI of each
    // event. A glob made from the file name does not match names that contain
    // glob characters such as [ ] { } * ?.
    const folder = vscode.Uri.joinPath(uri, "..");
    this.watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, "*"));
    const onEvent = (changed: vscode.Uri) => {
      if (this.isThisFile(changed)) {
        this.schedule();
      }
    };
    this.watcher.onDidChange(onEvent);
    this.watcher.onDidCreate(onEvent);
    // Tools that write a temporary file and rename it over the PDF cause a
    // delete event followed by a create event. The delay merges both.
    this.watcher.onDidDelete(onEvent);
  }

  private isThisFile(changed: vscode.Uri): boolean {
    return changed.toString() === this.uri.toString() || changed.fsPath === this.uri.fsPath;
  }

  /** Reports a possible change that was not seen by the watcher. */
  checkForChange(): void {
    this.schedule();
  }

  private schedule(): void {
    clearTimeout(this.timer);
    const delay = vscode.workspace.getConfiguration("pdfLive").get<number>("reloadDelay", 300);
    this.timer = setTimeout(() => void this.fire(), Math.max(0, delay));
  }

  private async fire(): Promise<void> {
    this.timer = undefined;
    try {
      await vscode.workspace.fs.stat(this.uri);
    } catch {
      this.onDidDeleteEmitter.fire();
      return;
    }
    this.onDidChangeEmitter.fire();
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.watcher.dispose();
    this.onDidChangeEmitter.dispose();
    this.onDidDeleteEmitter.dispose();
  }
}
