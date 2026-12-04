import * as vscode from "vscode";
import { PdfEditorProvider } from "./pdfEditorProvider";

export function activate(context: vscode.ExtensionContext): void {
  const provider = new PdfEditorProvider(context.extensionUri);
  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider(PdfEditorProvider.viewType, provider, {
      // Keep the rendered pages when the tab is in the background. Without this
      // option VS Code destroys the webview and the PDF is parsed again on
      // every tab switch.
      webviewOptions: { retainContextWhenHidden: true },
      supportsMultipleEditorsPerDocument: true,
    }),
    vscode.commands.registerCommand("pdfLive.reload", () => provider.activePreview?.reload()),
    vscode.commands.registerCommand("pdfLive.toggleSidebar", () => provider.activePreview?.toggleSidebar()),
    vscode.commands.registerCommand("pdfLive.navigateBack", () => provider.activePreview?.navigate("back")),
    vscode.commands.registerCommand("pdfLive.navigateForward", () => provider.activePreview?.navigate("forward")),
  );
}

export function deactivate(): void {
  // Nothing to clean up: all resources are registered in context.subscriptions.
}
