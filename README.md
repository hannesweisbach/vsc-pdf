# PDF Live

A PDF viewer for VS Code, based on [pdf.js](https://mozilla.github.io/pdf.js/).

- The sidebar shows the table of contents (the PDF outline) when a PDF opens.
- When the PDF file changes on disk, the viewer loads it again.
- After the reload, the view shows the same page at the same scroll position
  and zoom level.
- After the reload, the same TOC entries are expanded, and the TOC has the same
  scroll position.

Other functions: page numbers in the TOC, a mark on the TOC entry of the
section in view, page navigation, Back and Forward, zoom (toolbar, Ctrl + mouse
wheel), find (Ctrl+F, Enter, Shift+Enter), links in the PDF, password-protected
files, a resizable sidebar.

## Install

Search for **PDF Live** in the Extensions view, or run:

```sh
code --install-extension hannesweisbach.pdf-live
```

The extension is on the
[Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=hannesweisbach.pdf-live)
and on [Open VSX](https://open-vsx.org/extension/hannesweisbach/pdf-live)
(for VSCodium and other editors that use Open VSX).

If another PDF extension is installed, VS Code can open PDF files with that
extension. To select the viewer:

- For one file: right-click the file in the Explorer and select
  **Open With… → PDF Live**. If the file is already open, select
  **Reopen Editor With… → PDF Live** in the menu of the editor tab.
- For all PDF files: in the same list, select **Configure default editor for
  '\*.pdf'… → PDF Live**. This adds the following to `settings.json`, which
  you can also do by hand:

  ```json
  "workbench.editorAssociations": { "*.pdf": "pdfLive.viewer" }
  ```

## Back and Forward

Before a jump to a link target in the PDF, to a TOC entry or to a typed page
number, the viewer records the current position. To return to it, use one of:

- the arrow buttons in the toolbar,
- the Back and Forward buttons of the mouse,
- Alt+Left and Alt+Right (macOS: Ctrl+- and Ctrl+Shift+-). On Linux, VS Code's
  own keys for Go Back and Go Forward (Ctrl+Alt+- and Ctrl+Shift+-) also work.

The keys apply to the PDF only while it has a position to return to. Otherwise
they run the VS Code commands Go Back and Go Forward. The history stays when
the PDF is reloaded.

## Reload

- The viewer reloads the PDF `pdfLive.reloadDelay` ms after the last change of
  the file.
- If the file does not end with `%%EOF`, a tool (for example pdfLaTeX) is most
  likely still writing it. The viewer waits until the file is complete, for at
  most 5 s.
- The new version replaces the old one only when its visible pages are drawn,
  so the view does not show blank pages.
- An expanded TOC entry stays expanded, also when text is added before it.
- If a reload shows a shorter document (for example an intermediate result of a
  LaTeX run), the next reload goes back to the original position. The original
  position is discarded when you scroll, zoom or navigate.
- While its tab is visible, the viewer also checks the file once per second. It
  thus finds changes that the file watcher does not report, for example when
  the system limit of inotify instances is reached.
- A tab in the background does not reload. It reloads when it becomes visible.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `pdfLive.defaultZoom` | `auto` | Zoom level when a PDF is opened for the first time: `auto`, `page-width`, `page-fit` or `page-actual`. |
| `pdfLive.reloadDelay` | `300` | Time in ms without further file change events before the reload starts. |

Commands: **PDF Live: Reload Document**, **PDF Live: Toggle Table of
Contents**, **PDF Live: Go Back**, **PDF Live: Go Forward**.

## Limitations

- No thumbnails, no printing, no saving of form fields or annotations.
- JavaScript in PDF files is not executed.
- CMYK images with ICC profiles are converted without the profile.

## Development

To build the extension from source, run the tests or publish a release, see
[DEVELOPMENT.md](DEVELOPMENT.md).

## License

MIT, see [LICENSE](LICENSE). The extension contains pdf.js, which is under the
Apache License 2.0. The VSIX contains its license text in
`dist/webview/LICENSE-pdfjs.txt`.
