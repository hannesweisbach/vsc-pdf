import * as vscode from "vscode";
import { EDIT_LABELS, makeEdit, type EditRequest } from "./commentEditing";
import { PdfDocument, sentence } from "./pdfDocument";
import { PdfPreview } from "./pdfPreview";
import type { PrintServer } from "./printServer";

/**
 * The document of an editor that VS Code opens for a link with a fragment,
 * for example "file.pdf#page=5". It does not read or watch the file. See
 * PdfEditorProvider.openLink().
 */
class LinkDocument implements vscode.CustomDocument {
  constructor(readonly uri: vscode.Uri) {}

  dispose(): void {
    // Nothing to release.
  }
}

export class PdfEditorProvider implements vscode.CustomEditorProvider<PdfDocument | LinkDocument> {
  static readonly viewType = "pdfLive.viewer";

  private readonly onDidChangeCustomDocumentEmitter = new vscode.EventEmitter<vscode.CustomDocumentEditEvent<PdfDocument>>();
  /** Each comment edit, for the dirty state of the editor and for Undo and Redo. */
  readonly onDidChangeCustomDocument = this.onDidChangeCustomDocumentEmitter.event;

  /** The preview in the active editor tab, used by the commands. */
  activePreview: PdfPreview | undefined;

  private readonly previews = new Set<PdfPreview>();
  /** Link fragments for the next editor of a file, by the URI of the file. */
  private readonly pendingFragments = new Map<string, string>();

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly printServer: PrintServer,
  ) {}

  openCustomDocument(uri: vscode.Uri, context?: vscode.CustomDocumentOpenContext): PdfDocument | LinkDocument | Thenable<PdfDocument> {
    if (uri.fragment) {
      return new LinkDocument(uri);
    }
    const backup = context?.backupId;
    if (backup === undefined) {
      return new PdfDocument(uri);
    }
    // VS Code restores the edits that were not saved when it closed.
    return PdfDocument.readBackup(vscode.Uri.parse(backup)).then(
      (restored) => new PdfDocument(uri, restored),
      () => new PdfDocument(uri),
    );
  }

  async saveCustomDocument(document: PdfDocument | LinkDocument): Promise<void> {
    if (document instanceof PdfDocument) {
      await document.save();
    }
  }

  async saveCustomDocumentAs(document: PdfDocument | LinkDocument, destination: vscode.Uri): Promise<void> {
    if (document instanceof PdfDocument) {
      await document.saveAs(destination);
    }
  }

  async revertCustomDocument(document: PdfDocument | LinkDocument): Promise<void> {
    if (document instanceof PdfDocument) {
      await document.revert();
    }
  }

  async backupCustomDocument(document: PdfDocument | LinkDocument, context: vscode.CustomDocumentBackupContext): Promise<vscode.CustomDocumentBackup> {
    if (document instanceof PdfDocument) {
      await document.backup(context.destination);
    }
    return {
      id: context.destination.toString(),
      delete: () => void Promise.resolve(vscode.workspace.fs.delete(context.destination)).catch(() => undefined),
    };
  }

  /** Makes a comment edit that a webview asks for. Returns its uid, or null. */
  private async editComment(document: PdfDocument, request: EditRequest, base: number): Promise<string | null> {
    const edit = await makeEdit(document, request, base);
    if (!edit) {
      return null;
    }
    // Not during a save: VS Code would count the edit as saved.
    await document.whenEditable();
    const problem = document.tryAddEdit(edit);
    if (problem !== undefined) {
      void vscode.window.showWarningMessage(`PDF Live cannot make this change of the comments: ${sentence(problem)}`);
      return null;
    }
    this.onDidChangeCustomDocumentEmitter.fire({
      document,
      label: EDIT_LABELS[request.kind],
      undo: () => document.removeEdit(edit.uid),
      redo: () => document.addEdit(edit),
    });
    return edit.uid;
  }

  resolveCustomEditor(document: PdfDocument | LinkDocument, panel: vscode.WebviewPanel): void {
    if (document instanceof LinkDocument) {
      void this.openLink(document.uri, panel);
      return;
    }
    const preview = new PdfPreview(this.extensionUri, document, panel, this.printServer, (d, request, base) =>
      this.editComment(d, request, base),
    );
    this.previews.add(preview);
    const key = document.uri.toString();
    const fragment = this.pendingFragments.get(key);
    if (fragment !== undefined) {
      this.pendingFragments.delete(key);
      preview.showFragment(fragment);
    }
    if (panel.active) {
      this.setActivePreview(preview);
    }
    panel.onDidChangeViewState(() => {
      if (panel.active) {
        this.setActivePreview(preview);
      } else if (this.activePreview === preview) {
        this.setActivePreview(undefined);
      }
    });
    preview.onDidChangeState(() => {
      if (this.activePreview === preview) {
        this.updateContextKeys();
      }
    });
    panel.onDidDispose(() => {
      this.previews.delete(preview);
      if (this.activePreview === preview) {
        this.setActivePreview(undefined);
      }
    });
  }

  /**
   * VS Code opens a link such as "file.pdf#page=5" (for example from a
   * Markdown file) in an editor of its own, because the URI with the fragment
   * is a different resource than the file. Such an editor would stay open
   * next to an editor of the file, and a second click on the same link would
   * only activate it, without a jump to the target.
   *
   * Therefore the fragment goes to the editor of the file in the same editor
   * group. If there is none, VS Code opens one. Then the editor of the link
   * closes, so that an editor tab never has a fragment in its URI.
   */
  private async openLink(uri: vscode.Uri, panel: vscode.WebviewPanel): Promise<void> {
    const file = uri.with({ fragment: "" });
    const fragment = uri.fragment;
    const column = panel.viewColumn;
    // An editor that opens in the background (not active) does not take the focus.
    const preserveFocus = !panel.active;
    try {
      const existing = this.findPreview(file, (preview) => preview.panel.viewColumn === column);
      if (existing) {
        existing.showFragment(fragment);
        existing.panel.reveal(column, preserveFocus);
        return;
      }
      const key = file.toString();
      this.pendingFragments.set(key, fragment);
      try {
        await vscode.commands.executeCommand("vscode.openWith", file, PdfEditorProvider.viewType, {
          viewColumn: column,
          preserveFocus,
          // With "workbench.editor.enablePreview", VS Code opens a link in a
          // preview editor (title in italics). The new editor keeps this mode.
          preview: findTab(uri, column)?.isPreview ?? false,
        });
      } finally {
        if (this.pendingFragments.get(key) === fragment) {
          // No new editor took the fragment: VS Code showed an editor that was
          // open already, for example in another group if the setting
          // "workbench.editor.revealIfOpen" is on.
          this.pendingFragments.delete(key);
          this.findPreview(file, (preview) => preview.panel.active)?.showFragment(fragment);
        }
      }
    } catch (error) {
      // For example, the file of the link does not exist.
      const name = file.path.slice(file.path.lastIndexOf("/") + 1);
      void vscode.window.showErrorMessage(`Cannot open ${name}#${fragment}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      panel.dispose();
    }
  }

  private findPreview(file: vscode.Uri, filter: (preview: PdfPreview) => boolean): PdfPreview | undefined {
    const key = file.toString();
    for (const preview of this.previews) {
      if (preview.document.uri.toString() === key && filter(preview)) {
        return preview;
      }
    }
    return undefined;
  }

  private setActivePreview(preview: PdfPreview | undefined): void {
    this.activePreview = preview;
    this.updateContextKeys();
  }

  /**
   * The keybindings of Go Back, Go Forward and Print (see package.json) apply
   * only while these keys are true. Otherwise the same keys run the VS Code
   * commands of the same name (Ctrl+P: Quick Open).
   */
  private updateContextKeys(): void {
    const preview = this.activePreview;
    void vscode.commands.executeCommand("setContext", "pdfLive.canNavigateBack", preview?.history.canGoBack ?? false);
    void vscode.commands.executeCommand("setContext", "pdfLive.canNavigateForward", preview?.history.canGoForward ?? false);
    void vscode.commands.executeCommand("setContext", "pdfLive.viewerFocus", preview?.focused ?? false);
  }
}

/** The tab of an editor of this extension for `uri` in the editor group `column`. */
function findTab(uri: vscode.Uri, column: vscode.ViewColumn | undefined): vscode.Tab | undefined {
  const group = vscode.window.tabGroups.all.find((g) => g.viewColumn === column);
  return group?.tabs.find(
    (tab) =>
      tab.input instanceof vscode.TabInputCustom &&
      tab.input.viewType === PdfEditorProvider.viewType &&
      tab.input.uri.toString() === uri.toString(),
  );
}
