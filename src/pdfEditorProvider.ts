import * as vscode from "vscode";
import { PdfDocument } from "./pdfDocument";
import { PdfPreview } from "./pdfPreview";

export class PdfEditorProvider implements vscode.CustomReadonlyEditorProvider<PdfDocument> {
  static readonly viewType = "pdfLive.viewer";

  /** The preview in the active editor tab, used by the commands. */
  activePreview: PdfPreview | undefined;

  constructor(private readonly extensionUri: vscode.Uri) {}

  openCustomDocument(uri: vscode.Uri): PdfDocument {
    return new PdfDocument(uri);
  }

  resolveCustomEditor(document: PdfDocument, panel: vscode.WebviewPanel): void {
    const preview = new PdfPreview(this.extensionUri, document, panel);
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
    preview.onDidChangeHistory(() => {
      if (this.activePreview === preview) {
        this.updateContextKeys();
      }
    });
    panel.onDidDispose(() => {
      if (this.activePreview === preview) {
        this.setActivePreview(undefined);
      }
    });
  }

  private setActivePreview(preview: PdfPreview | undefined): void {
    this.activePreview = preview;
    this.updateContextKeys();
  }

  /**
   * The keybindings of Go Back and Go Forward (see package.json) apply only
   * while these keys are true. Otherwise the same keys run the VS Code
   * commands of the same name.
   */
  private updateContextKeys(): void {
    const history = this.activePreview?.history;
    void vscode.commands.executeCommand("setContext", "pdfLive.canNavigateBack", history?.canGoBack ?? false);
    void vscode.commands.executeCommand("setContext", "pdfLive.canNavigateForward", history?.canGoForward ?? false);
  }
}
