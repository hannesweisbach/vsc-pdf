# PDF Live

A PDF viewer for VS Code, based on [pdf.js](https://mozilla.github.io/pdf.js/).

- The sidebar shows the table of contents (the PDF outline) when a PDF opens.
- When the PDF file changes on disk, the viewer loads it again.
- After the reload, the view shows the same page at the same scroll position
  and zoom level.
- After the reload, the same TOC entries are expanded, and the TOC has the same
  scroll position.

Other functions: page numbers in the TOC, a mark on the TOC entry of the
section in view, page navigation, zoom (toolbar, Ctrl + mouse wheel), find
(Ctrl+F, Enter, Shift+Enter), links in the PDF, password-protected files, a
resizable sidebar.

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

## Install

```sh
npm install
npm run package
code --install-extension pdf-live-0.1.0.vsix
```

If another PDF extension is installed, VS Code can open PDF files with that
extension. To use this viewer for all PDF files, add this to `settings.json`:

```json
"workbench.editorAssociations": { "*.pdf": "pdfLive.viewer" }
```

For one file, use **Reopen Editor With… → PDF Live** from the editor
tab menu.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `pdfLive.defaultZoom` | `auto` | Zoom level when a PDF is opened for the first time: `auto`, `page-width`, `page-fit` or `page-actual`. |
| `pdfLive.reloadDelay` | `300` | Time in ms without further file change events before the reload starts. |

Commands: **PDF Live: Reload Document**, **PDF Live: Toggle Table of
Contents**, **PDF Live: Go Back**, **PDF Live: Go Forward**.

## How the reload works

1. A file system watcher reports a change of the PDF. While the editor tab is
   visible, the extension also compares the modification time and size of the
   file once per second. This check finds changes that the watcher does not
   report, for example when the system limit of inotify instances is reached.
2. After `reloadDelay` ms without a further change, the extension reads the
   file.
3. If the file does not end with `%%EOF`, a tool (for example pdfLaTeX) is most
   likely still writing it. The extension reads the file again every 250 ms,
   for at most 5 s.
4. If the content is identical to the content on screen, nothing happens.
5. The webview opens the new document in a second, hidden view, sets the zoom
   and scroll position of the current view, and waits until the visible pages
   are rendered. Then it replaces the old view with the new one. There is no
   frame with blank pages.
6. The TOC is built again. An entry is identified by its title and the titles
   of its parents, so an entry stays expanded when text is added before it.

If a reload shows a shorter document (for example an intermediate result of a
LaTeX run), the next reload goes back to the original position. The original
position is discarded when you scroll, zoom or navigate.

A tab in the background does not reload. It reloads when it becomes visible.

## Development

```sh
npm install
npm run build        # or: npm run watch
```

Press F5 in VS Code to start an Extension Development Host with the extension.

Tests:

```sh
npm run fixtures     # builds test/fixtures/*.pdf, needs pdflatex
npm test             # CHROME_PATH=/path/to/chrome selects the browser
```

- `test/extension.test.mjs` tests the extension host code (watcher events,
  `%%EOF` check, poll, hidden tabs) with a stand-in for the `vscode` module.
- `test/webview.test.mjs` loads the webview page in Chrome, from a different
  origin than its resources as in VS Code, and checks the reload behaviour.
  Without `CHROME_PATH` the test uses a Chrome from `~/.cache/puppeteer` or
  `/usr/bin/google-chrome`.

### GitHub Actions

`.github/workflows/ci.yml` runs the tests and builds the VSIX for every pull
request, every push to `main` and every tag `v*`. The VSIX is an artifact of
the workflow run.

To publish a version to [Open VSX](https://open-vsx.org):

1. Set `version` in `package.json`, for example `0.1.1`, and merge it to `main`.
2. Push the tag `v0.1.1`. The `publish` job checks that the tag and the version
   are the same, and publishes the VSIX of the `build` job.

A tag with `rc` in its name, for example `v0.1.1rc1`, is a release candidate.
For such a tag only the `build` job runs: the VSIX is an artifact of the run,
and nothing is published.

The `publish` job uses trusted publishing: it gets an OIDC token from GitHub,
and `ovsx` exchanges it for an Open VSX publishing token that is valid for a
few minutes. No stored token is necessary. The job runs in the GitHub
environment `open-vsx`.

Open VSX registers a trusted publisher only for an extension that already has
a published version. Set up the first release as follows:

1. Log in to [open-vsx.org](https://open-vsx.org) with GitHub, link an Eclipse
   account, and sign the Publisher Agreement. Create an access token.
2. Create the namespace: `npx ovsx create-namespace hannesweisbach -p <token>`.
3. In the GitHub repository, create the environment `open-vsx`
   (**Settings → Environments**). Under **Deployment branches and tags**,
   allow the tag pattern `v*` only. Turn off **Allow administrators to bypass
   configured protection rules**. Add the token as the environment secret
   `OVSX_PAT`.
4. Push the tag of the first version. While `OVSX_PAT` is set, `ovsx` publishes
   with the token.
5. On open-vsx.org, open **Settings → Trusted Publishers** and register
   GitHub Actions for the extension `hannesweisbach.pdf-live`: owner
   `hannesweisbach`, repository `vsc-pdf`, workflow `ci.yml`, environment
   `open-vsx`.
6. Delete the secret `OVSX_PAT` and delete the token on open-vsx.org.

Each later tag `v*` then publishes without a token. If the workflow file is
renamed, delete the trusted publisher on open-vsx.org and register it again.

Source layout:

| Path | Content |
| --- | --- |
| `src/pdfDocument.ts` | File watcher and change delay |
| `src/pdfPreview.ts` | One editor panel: reads the file, sends it to the webview |
| `src/webviewHtml.ts` | Webview HTML and Content Security Policy |
| `webview/main.ts` | Loading, view swap on reload, toolbar, find, sidebar |
| `webview/docView.ts` | One pdf.js viewer for one loaded document |
| `webview/outline.ts` | TOC tree |
| `webview/history.ts` | Positions for Back and Forward |

The webview uses the legacy build of pdf.js. The modern build calls JavaScript
functions that older Electron versions of VS Code do not have.

## Limitations

- No thumbnails, no printing, no saving of form fields or annotations.
- JavaScript in PDF files is not executed.
- CMYK images with ICC profiles are converted without the profile.

## License

MIT, see [LICENSE](LICENSE). The extension contains pdf.js, which is under the
Apache License 2.0. The VSIX contains its license text in
`dist/webview/LICENSE-pdfjs.txt`.
