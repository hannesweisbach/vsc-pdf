# Development notes

## Build

Requires Node.js 22 or later. The CI uses Node.js 24.

```sh
npm install
npm run build        # or: npm run watch
```

Press F5 in VS Code to start an Extension Development Host with the extension.

To install a build in VS Code:

```sh
npm run package
code --install-extension pdf-live-<version>.vsix
```

## Tests

```sh
npm run fixtures     # builds test/fixtures/*.pdf, needs pdflatex
npm test             # CHROME_PATH=/path/to/chrome selects the browser
```

- `test/extension.test.mjs` tests the extension host code (watcher events,
  `%%EOF` check, poll, hidden tabs, links with a fragment) with a stand-in for
  the `vscode` module.
- `test/webview.test.mjs` loads the webview page in Chrome, from a different
  origin than its resources as in VS Code, and checks the reload behaviour,
  the link fragments and the print page. The print test needs the PDF viewer
  of Chrome: use Chrome, not `chrome-headless-shell`.
  Without `CHROME_PATH` the test uses a Chrome from `~/.cache/puppeteer` or
  `/usr/bin/google-chrome`.

`npm run typecheck` checks the types of the extension and of the webview.

## Example document

`examples/example.pdf` is a document to try the viewer by hand. Each section
shows one function: TOC, links with Back and Forward, find, form fields,
print, a landscape page and the live reload. The footer of each page
shows the time of the build, so you can see when the viewer reloads.

```sh
cd examples
pdflatex example.tex && pdflatex example.tex
```

## Source layout

| Path | Content |
| --- | --- |
| `src/pdfEditorProvider.ts` | Custom editor provider, links with a fragment |
| `src/pdfDocument.ts` | File watcher and change delay |
| `src/pdfPreview.ts` | One editor panel: reads the file, sends it to the webview |
| `src/webviewHtml.ts` | Webview HTML and Content Security Policy |
| `webview/main.ts` | Loading, view swap on reload, toolbar, find, sidebar |
| `webview/docView.ts` | One pdf.js viewer for one loaded document |
| `webview/outline.ts` | TOC tree |
| `webview/history.ts` | Positions for Back and Forward |
| `src/printServer.ts` | Local web server for the print page |
| `webview/print.ts` | Print page in the browser: shows the document, opens the print dialog |

The webview uses the legacy build of pdf.js. The modern build calls JavaScript
functions that older Electron versions of VS Code do not have.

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

A tab in the background does not reload. It reloads when it becomes visible.

## How a link with a fragment opens

1. VS Code opens a link such as `file.pdf#page=5` in an editor for the URI
   with the fragment. For VS Code, this URI is a different resource than
   `file.pdf`. `openCustomDocument()` returns a `LinkDocument` for it, which
   does not read or watch the file.
2. `PdfEditorProvider.openLink()` sends the fragment to the editor of
   `file.pdf` in the same editor group. If there is none, it opens one with the
   command `vscode.openWith`. Then it closes the editor of the link. Thus no
   editor tab has a fragment in its URI. A tab with a fragment would stay open
   next to the tab of the file, and for a second click on the same link VS Code
   would only activate that tab, without a jump to the target.
3. The webview gives the fragment to `PDFLinkService.setHash()`, which the
   pdf.js viewer uses for the fragment of its URL. For the parameters `search`
   and `pagemode`, `setHash()` only sends the events `findfromurlhash` and
   `pagemode`. `webview/main.ts` handles them.
4. If the fragment arrives before the first load, the target replaces the
   saved position, and the jump is not recorded in the Back history. When all
   page sizes are known, the view goes to the location of the target again,
   as after any first load.

## How printing works

A webview cannot print. VS Code creates the frame of the webview with a sandbox
that does not have the flag `allow-modals`, so the browser ignores
`window.print()`. The extension therefore prints through the system browser:

1. The webview sends the document on screen to the extension:
   `PDFDocumentProxy.getData()`, or `saveDocument()` if the form fields have
   values. `saveDocument()` appends the values as an incremental update; the
   file does not change.
2. `PrintServer` starts an HTTP server on 127.0.0.1 with a random port and
   adds a job with a random key. The print page is at
   `http://127.0.0.1:<port>/<key>/`. `vscode.env.asExternalUri` forwards the
   port in a remote window, and `vscode.env.openExternal` opens the page.
3. The print page shows `document.pdf` in an iframe, in the PDF viewer of the
   browser. When the frame has loaded, `webview/print.ts` calls `print()` of
   the window in the frame. The browser then prints the PDF, not the page.
   Firefox (87 and later) fires the load event of the frame when its viewer
   is ready to print. The Print button and Ctrl+P outside the frame call
   `print()` again.
4. The server serves only the print page, `print.js` and the document. The
   document has `Content-Disposition: inline` with the file name, and no CSP
   header, which could stop the PDF viewer. A job is removed 10 minutes after
   its last request. The server stops when it has no jobs.

`test/webview.test.mjs` replaces `window.print()` in every frame of the print
page and checks that the frame with the PDF viewer of Chrome gets the call.
The tests cannot open a real print dialog: check it by hand after a change.

## Release

`.github/workflows/ci.yml` runs the tests and builds the VSIX for every pull
request, every push to `main` and every tag `v*`. The VSIX is an artifact of
the workflow run.

To publish a version to the Visual Studio Marketplace and to Open VSX:

1. Set the version, for example `npm version 0.1.1 --no-git-tag-version`. This
   changes `package.json` and `package-lock.json`. Merge it to `main`.
2. Push the tag `v0.1.1`. The jobs `publish-openvsx` (Open VSX) and
   `publish-marketplace` (Visual Studio Marketplace) check that the tag and
   the version are the same, and publish the VSIX of the `build` job.

A tag with `rc` in its name, for example `v0.1.1rc1`, is a release candidate.
For such a tag only the `build` job runs: the VSIX is an artifact of the run,
and nothing is published.

The two publish jobs are independent. If one of them fails, correct the cause
and use **Re-run failed jobs**. A re-run uses the workflow file of the tagged
commit: if `ci.yml` must change, release a new version.

### Trusted publishing

Both publish jobs use trusted publishing: the job gets an OIDC token from
GitHub, and `ovsx` or `vsce` exchanges it for a publishing token that is valid
for a few minutes. No stored token is necessary.

| | Open VSX | Visual Studio Marketplace |
| --- | --- | --- |
| Job | `publish-openvsx` | `publish-marketplace` |
| GitHub environment | `open-vsx` | `vs-marketplace` |
| Registration | open-vsx.org, **Settings → Trusted Publishers**, extension `hannesweisbach.pdf-live` | marketplace.visualstudio.com/manage, publisher `hannesweisbach`, **Trusted Publishing** |

Both registrations name the owner `hannesweisbach`, the repository `vsc-pdf`,
the workflow `ci.yml` and the environment of the job. If the workflow file or
an environment is renamed, change the registration.

Each environment (**Settings → Environments**) allows only the tag pattern
`v*` under **Deployment branches and tags**, with **Allow administrators to
bypass configured protection rules** turned off. Thus only a tag `v*` can get
a token that the registries accept, also if a branch changes the workflow.
