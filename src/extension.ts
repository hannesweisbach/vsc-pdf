import * as vscode from "vscode";
import { PdfEditorProvider } from "./pdfEditorProvider";
import { PrintServer } from "./printServer";

export function activate(context: vscode.ExtensionContext): void {
  const printServer = new PrintServer(vscode.Uri.joinPath(context.extensionUri, "dist", "webview").fsPath);
  const provider = new PdfEditorProvider(context.extensionUri, printServer);
  context.subscriptions.push(
    printServer,
    vscode.window.registerCustomEditorProvider(PdfEditorProvider.viewType, provider, {
      // Keep the rendered pages when the tab is in the background. Without this
      // option VS Code destroys the webview and the PDF is parsed again on
      // every tab switch.
      webviewOptions: { retainContextWhenHidden: true },
      supportsMultipleEditorsPerDocument: true,
    }),
    vscode.commands.registerCommand("pdfLive.reload", () => provider.activePreview?.reload()),
    vscode.commands.registerCommand("pdfLive.toggleSidebar", () => provider.activePreview?.toggleSidebar()),
    vscode.commands.registerCommand("pdfLive.toggleComments", () => provider.activePreview?.toggleComments()),
    vscode.commands.registerCommand("pdfLive.navigateBack", () => provider.activePreview?.navigate("back")),
    vscode.commands.registerCommand("pdfLive.navigateForward", () => provider.activePreview?.navigate("forward")),
    vscode.commands.registerCommand("pdfLive.print", () => provider.activePreview?.print()),
  );
}

export function deactivate(): void {
  // Nothing to clean up: all resources are registered in context.subscriptions.
}
