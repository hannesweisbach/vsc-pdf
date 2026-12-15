# Development notes

## Build

Requires Node.js 24 or later, like the CI.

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
npm run fixtures     # builds test/fixtures/*.pdf, needs pdflatex and qpdf
npm test             # CHROME_PATH=/path/to/chrome selects the browser
```

- `test/pdf.test.mjs` tests the PDF writer of the comments (`src/pdf`). It
  applies edits to `comments.pdf` (cross-reference streams) and to
  `comments-classic.pdf` (a cross-reference table), and reads the result
  with pdf.js. If qpdf is installed, `qpdf --check` checks each result.
- `test/extension.test.mjs` tests the extension host code (watcher events,
  `%%EOF` check, poll, hidden tabs, links with a fragment, the setting of the
  comments) with a stand-in for the `vscode` module.
- `test/webview.test.mjs` loads the webview page in Chrome, from a different
  origin than its resources as in VS Code, and checks the reload behaviour,
  the link fragments, the print page, the sidebars and the comments. The
  comments are in `test/fixtures/comments.pdf`. The print test needs
  the PDF viewer of Chrome: use Chrome, not `chrome-headless-shell`.
  Without `CHROME_PATH` the test uses a Chrome from `~/.cache/puppeteer` or
  `/usr/bin/google-chrome`.

`npm run typecheck` checks the types of the extension and of the webview.

## Example document

`examples/example.pdf` is a document to try the viewer by hand. Each section
shows one function: TOC, links with Back and Forward, find, form fields,
comments, print, a landscape page and the live reload. The footer of each page
shows the time of the build, so you can see when the viewer reloads.

```sh
cd examples
pdflatex example.tex && pdflatex example.tex
```

## Icon

`images/icon.png` is the icon in the Marketplace and in the Extensions view.
`images/make-icon.mjs` draws it as SVG: a sheet with "PDF", turned a little,
in a ring of two arrows that chase each other. Change the script, then write
the SVG and the PNG again. `rsvg-convert` is part of librsvg (Debian and
Ubuntu: `librsvg2-bin`, Homebrew: `librsvg`).

```sh
node images/make-icon.mjs images/icon.svg
rsvg-convert -w 256 -h 256 images/icon.svg -o images/icon.png
```

The colours are blue and orange from the Okabe-Ito palette: they stay
different for all types of colour blindness. Look at the icon also at 40
and 28 pixels, on a light and on a dark background.

## Source layout

| Path | Content |
| --- | --- |
| `src/pdfEditorProvider.ts` | Custom editor provider, links with a fragment |
| `src/pdfDocument.ts` | File watcher and change delay, the comment edits: Undo, save, backup |
| `src/commentEditing.ts` | Edits that the webview asks for: author, questions, date |
| `src/pdf/` | PDF reader and writer for comments: objects, cross-reference sections, incremental update |
| `src/pdfPreview.ts` | One editor panel: reads the file, sends it to the webview |
| `src/webviewHtml.ts` | Webview HTML and Content Security Policy |
| `webview/main.ts` | Loading, view swap on reload, toolbar, find, the panels of the sidebars |
| `webview/docView.ts` | One pdf.js viewer for one loaded document |
| `webview/sidebar.ts` | Sidebar on the left or right: panels, tabs, show and hide, width |
| `webview/outline.ts` | TOC tree |
| `webview/comments.ts` | Comments: reads the annotations of a document, the list in the sidebar, its text fields |
| `webview/annotate.ts` | Positions of new comments: a click on a page, the selected text |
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

A reload that comes while the extension reads the file waits until the read
is done. Of several waiting reloads, the strongest stays: **Reload Document**
also loads unchanged content, a change event does not.

## How comments are written

pdf.js can save some annotation types, but no notes and no replies (`/IRT`),
so the extension has a writer of its own in `src/pdf/`. It reads the
cross-reference tables and streams, object streams and hybrid files, and
appends the new and changed objects as an incremental update: the bytes of
the file stay as they are. The update has a cross-reference stream if the
file ends with one, else a table. In a hybrid file, the table of a section
comes before its `/XRefStm` stream (7.5.8.4), as in pdf.js. Encrypted files
are refused.

`PdfDocument` keeps the file as it was read (the base) and the list of edits.
The editors show the base with all edits applied. Undo removes an edit from
the list, Redo puts it back. A save writes the base with all edits, so Undo
after a save also works: the next save leaves the comment out. The document
keeps a copy of the edit list of the last save. Revert goes back to that
list, also to a saved edit that Undo has removed since, because VS Code goes
back to the Undo step of the save.

A new edit is applied before it gets an Undo step. If the file cannot take
it, for example because its comment is gone, the extension refuses it with a
message. If the edits cannot be applied at all, the editors show the file as
it was saved, without the new comments, and a save is refused until Undo or
Revert.

VS Code counts the edits that it knows when it gets the answer to a save as
saved. So one save runs at a time, and a new edit from a webview waits until
the answer is sent: a timer after `saveCustomDocument()` resolves. Undo and
Redo do not wait. If they change the edits during the write, the save writes
the file again, until the edits stop changing. An Undo after the last check
and before VS Code has the answer can still be counted as saved.

A backup (hot exit) is JSON, version 3, with all edits. After a save, it also
has the edit list of the save, the hash of the saved file, and the length
and hash of the base. A restored editor whose file is still as it was saved
takes the start of the file as the base, so it can change and undo the saved
comments. A restored editor that has not read the file yet writes its
restored state into its own backup. Edits in a backup are checked: those that
are not valid are left out with a message. Backups of version 1 and 2 can
still be read.

The writer gives the same bytes for the same base and edits: the name
(`/NM`) of a new annotation is the uid of its edit, new objects get the
numbers after the last one of the file without gaps, and the new file ID is
an MD5 hash of the update. So the file that a save writes has the hash of
the content on screen, and its file event does not reload the viewer.

Bytes on disk that differ from the last save (or from the base, before a
save) are a change on disk, for example a new LaTeX build. They become the
new base. The saved edits are dropped (they were in the old file), and the
edits that are not saved apply to the new file. An edit of a comment of the
file names the comment by its pdf.js ID and a key: subtype, `/NM`, author
and text. In a new build, the comment can have another ID: the writer finds
it by its key, or drops the edit. A saved edit can have changed the text of
the comment: the keys of all edits, also of those that Undo has removed,
follow the texts of the saved edits. That needs no old file, for example
after a restore, and the ID is only a hint. The keys change in the edit
objects, because the Undo and Redo steps of VS Code hold them. An edit of a comment that a saved edit made names it by uid:
the writer finds it in the new file by its `/NM`. A read that overlaps a
write of a save does not count: it can have the file from before the write,
or a part of it. A base that the writer cannot read, for example a part of a
build, keeps the edits for the next base, and Save and Save As are refused
meanwhile.

The webview sends the base of the comments in its list with each edit. The
extension refuses an edit that names a comment by its ID for another base:
after a reload, the list can still show the comments of the file before.
With a new base, an open text field goes to the comment with the same
subtype, author and text, because the ID can be another comment now. While
the file takes no comments, for example during a build, a text field with
typed text stays open, but cannot send.

A new annotation has a new ID with each change of the edits. The webview
gets the uid of the edit of each new annotation with each load, and names
new annotations by uid in its edits.

## Password prompts

pdf.js asks the webview for the password. The webview asks the extension
(`passwordRequest` with an ID), and the extension shows an input box and
sends the answer back (`password` with the same ID). VS Code shows one input
box at a time: a new one closes the open one, and so do Quick Open and the
Command Palette. Thus:

- The extension shows the prompts of all editors one after the other. A new
  request of an editor, for example after a reload, closes the waiting or
  open prompt of that editor.
- The webview ignores an answer with an old ID.
- A prompt that closes without a password counts as Cancel. The message
  over the pages then has the button **Enter Password**: the webview asks
  the extension to send the file again (`reload`). It cannot open the same
  bytes again, because pdf.js transfers them to its worker.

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

The parameters are those of the pdf.js viewer, joined with `&`:

- `page=5`
- `zoom=150` or `zoom=150,x,y`; also `auto`, `page-width`, `page-fit`,
  `page-actual` and the destination types `Fit`, `FitB`, `FitH,top`,
  `FitBH,top`, `FitV,left`, `FitBV,left` and `FitR,left,bottom,right,top`
- `nameddest=chapter.4`, or only `chapter.4`
- an explicit destination in JSON, for example `[4,{"name":"Fit"}]`, with the
  page index from 0
- `search=word1 word2`, with `phrase=true` for a phrase
- `pagemode=bookmarks` or `pagemode=none`: shows or hides the sidebar with the
  TOC

Coordinates are in PDF units (1/72 inch), with the origin at the bottom left
corner of the page.

## How printing works

A webview cannot print. VS Code creates the frame of the webview with a sandbox
that does not have the flag `allow-modals`, so the browser ignores
`window.print()`. The extension therefore prints through the system browser:

1. The webview sends the document on screen to the extension:
   `PDFDocumentProxy.getData()`, or `saveDocument()` if the form fields have
   values. `saveDocument()` appends the values as an incremental update; the
   file does not change. If `saveDocument()` fails, the webview sends the
   file. If a reload replaces the document meanwhile, the webview sends the
   new document: the request for the old one can fail, or never get an
   answer. A request within 1 s after the last request, also an ignored
   one, is ignored: a double click or a held Ctrl+P opens one print page.
2. `PrintServer` starts an HTTP server on 127.0.0.1 with a random port and
   adds a job with a random key. The print page is at
   `http://127.0.0.1:<port>/<key>/`. `vscode.env.openExternal` opens the
   page, and in a remote window also forwards the port. Do not give it the
   result of `vscode.env.asExternalUri`: it would forward the forwarded port
   again. If the browser does not open, a warning offers to copy the
   address; only that address goes through `asExternalUri`.
3. The print page shows `document.pdf` in an iframe, in the PDF viewer of the
   browser; without `print.js` too. When the frame has loaded the document,
   `webview/print.ts` calls `print()` of the window in the frame. The
   browser then prints the PDF, not the page. After each load of the frame,
   the page decides what the frame shows (`FrameState`):
   - Chrome: the document is a frame at the address of the document whose
     `contentType` is `application/pdf`. A reply of the server with an error
     (for example an expired page) has the same address, but is text.
   - Firefox: the frame shows the PDF viewer of Firefox, which has another
     origin: the page cannot read the address of the frame, but `print()` of
     the frame works. Firefox (87 and later) fires the load event of the
     frame when its viewer is ready to print.
   - A frame of another origin can also be an error page of the browser, or
     the viewer of a PDF extension. Before the page takes such a frame for
     the document the first time, it asks the server (`status`) whether it
     has sent the document. If `print()` of the frame fails (a PDF
     extension in Chrome), the status line says to print in the viewer.
   - After Chrome has shown the document, a frame of another origin is
     another page (the error page for a link that the CSP blocks). After
     Firefox has shown its viewer, it is the viewer again (for example after
     Back in the frame). Firefox keeps the document in the frame for a link
     that the CSP blocks.
   - Firefox fires no load event for its error page in the frame. While the
     frame does not show the document, the page checks every 10 s: an empty
     frame means a download; a frame of another origin whose document the
     server has not sent means an error.

   The load event of the page comes after the load event of the frame: if
   the frame has loaded before `print.js` runs, the page decides then. The
   Print button and Ctrl+P outside the frame call `print()` again.

   Ctrl+P while the frame has the keyboard focus (after a click into the
   document) does not reach the page: Chrome (unless the frame has a
   selection) and Firefox then print the page itself. Thus the page does
   not give the frame the focus before `print()`, and it takes the focus
   back after each print dialog (`afterprint` too). The print style of the
   page shows only a note to close the dialog and press Ctrl+P again.

   A visible Firefox does not open the print dialog by itself (tested by
   hand); the status line then says to click Print. The headless Firefox of
   the test prints on load.
4. The server serves only the print page, `print.js`, the document and
   `status`. The
   document has `Content-Disposition: inline` with the file name, and no CSP
   header, which could stop the PDF viewer. A job is removed 10 minutes after
   its last request. The server keeps one job per file (by its URI): a new
   print of a file removes the older job of that file, and its print page
   expires. If the browser does not open and the user closes the warning,
   the job is removed at once. The server stops when it has no
   jobs. A new server uses
   the port of the last one if it is free, so that VS Code does not forward
   one more port in a remote window.
5. The key is in the command line of `xdg-open` and of the browser, which
   other users can read. On Linux, the server therefore finds the owner of
   the client socket and accepts only connections of the user of VS Code
   (else HTTP 403, with the reason). The client socket is in
   `/proc/net/tcp`, or in `/proc/net/tcp6` if the client connects through
   an IPv6 socket to `::ffff:127.0.0.1`. The client address can be any
   address in 127.0.0.0/8, so the search uses the addresses and ports that
   the server sees. The check fails closed: if the server cannot find the
   client socket, or the socket belongs to root, it refuses the connection.
   A print that fails is better than a document that another user reads.
   Not tested in WSL 2: a browser in Windows that reaches the server through
   the localhost relay of WSL (root) would be refused. The check does not
   cover the local end of a forwarded port in a remote window.

`test/webview.test.mjs` replaces `window.print()` in every frame of the print
page and checks that the frame with the PDF viewer of Chrome gets the call.
`test/firefox.test.mjs` sets Firefox to print without a dialog into a PDF
file, and checks that file. Playwright cannot control an installed Firefox,
so this test uses WebDriver BiDi. It skips if it finds no Firefox
(`FIREFOX_PATH`). The tests cannot open a real print dialog, and they send
Ctrl+P to the page as an event, past the focus and the keys of the browser:
check the dialog and Ctrl+P by hand after a change, also after a click into
the document.

Ctrl+P prints only while the webview has the keyboard focus: the webview
tells the extension when it gets and loses the focus, and the extension sets
the context key `pdfLive.viewerFocus`. When the panel becomes active, the
extension asks the webview (`checkFocus`): a webview that has kept the focus
gets no new focus event. The focus keys of VS Code
(`sideBarFocus`, `panelFocus` and so on) do not cover all other parts of the
window, for example the tabs and the status bar.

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
