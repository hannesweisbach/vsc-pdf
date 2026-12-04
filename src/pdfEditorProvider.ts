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
      this.activePreview = preview;
    }
    panel.onDidChangeViewState(() => {
      if (panel.active) {
        this.activePreview = preview;
      } else if (this.activePreview === preview) {
        this.activePreview = undefined;
      }
    });
    panel.onDidDispose(() => {
      if (this.activePreview === preview) {
        this.activePreview = undefined;
      }
    });
  }
}
