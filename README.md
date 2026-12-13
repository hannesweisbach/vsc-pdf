# PDF Live

A PDF viewer for VS Code, based on [pdf.js](https://mozilla.github.io/pdf.js/).

- The sidebar shows the table of contents (the PDF outline) when a PDF opens.
- The sidebar also shows the comments of the PDF: notes, highlights and other
  markup. A click on a comment goes to it.
- When the PDF file changes on disk, the viewer loads it again.
- After the reload, the view shows the same page at the same scroll position
  and zoom level.
- After the reload, the same TOC entries are expanded, and the TOC has the same
  scroll position.

Other functions: page numbers in the TOC, a mark on the TOC entry of the
section in view, page navigation, Back and Forward, zoom (toolbar, Ctrl + mouse
wheel), find (Ctrl+F, Enter, Shift+Enter), links in the PDF, links to a page of
the PDF (`file.pdf#page=5`), password-protected files, resizable sidebars on
the left and right, print (Ctrl+P) through the web browser.

## Install

Search for **PDF Live** in the Extensions view, or run:

```sh
code --install-extension hannesweisbach.pdf-live
```

The extension is on the
[Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=hannesweisbach.pdf-live)
and on [Open VSX](https://open-vsx.org/extension/hannesweisbach/pdf-live)
(for VSCodium and other editors that use Open VSX).

PDF Live also works in Restricted Mode, in a folder that VS Code does not
trust: it runs no code from the folder, and no JavaScript in PDF files.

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

Before a jump to a link target in the PDF, to a TOC entry, to a typed page
number or to the target of a link to the PDF (see
[Links to a page](#links-to-a-page)), the viewer records the current position.
To return to it, use one of:

- the arrow buttons in the toolbar,
- the Back and Forward buttons of the mouse,
- Alt+Left and Alt+Right (macOS: Ctrl+- and Ctrl+Shift+-). On Linux, VS Code's
  own keys for Go Back and Go Forward (Ctrl+Alt+- and Ctrl+Shift+-) also work.

The keys apply to the PDF only while it has a position to return to. Otherwise
they run the VS Code commands Go Back and Go Forward. The history stays when
the PDF is reloaded.

## Links to a page

A link to a PDF file can select a position in the file with a fragment after
`#`, for example in a Markdown file:

```markdown
[Timing diagram](docs/datasheet.pdf#page=12)
[Chapter 4](build/thesis.pdf#nameddest=chapter.4)
```

When VS Code opens such a link (for example from the Markdown editor, from the
Markdown preview or with the command `vscode.open`), the viewer shows the
target:

- If the PDF is open in the editor group, that editor shows the target. Back
  returns to the previous position.
- Otherwise VS Code opens the PDF at the target. The saved position of the file
  is not used.

The viewer accepts the fragments of the pdf.js viewer. To use several
parameters, join them with `&`, for example `#page=5&zoom=150`.

| Fragment | Target |
| --- | --- |
| `page=5` | Page 5. |
| `zoom=150` | Zoom 150 %. The values `auto`, `page-width`, `page-fit` and `page-actual` are also possible. |
| `zoom=150,72,700` | Zoom 150 %, with the point x = 72, y = 700 at the top left corner of the view. |
| `zoom=Fit` or `zoom=FitB` | The full page. |
| `zoom=FitH,700` or `zoom=FitBH,700` | The page width, with y = 700 at the top edge of the view. |
| `zoom=FitV,72` or `zoom=FitBV,72` | The page height, with x = 72 at the left edge of the view. |
| `zoom=FitR,72,100,300,400` | The rectangle with left = 72, bottom = 100, right = 300 and top = 400. |
| `nameddest=chapter.4` | The named destination `chapter.4`. The LaTeX package hyperref makes destinations such as `chapter.4`, `section.2.3` and `page.7`. `\hypertarget{name}{text}` makes the destination `name`. |
| `chapter.4` | The same as `nameddest=chapter.4`. |
| `[4,{"name":"Fit"}]` | An explicit destination in JSON. The first value is the page index, which starts at 0. |
| `search=word1 word2` | Finds each word and marks all matches. A space can also be written as `+` or `%20`. |
| `search=word1 word2&phrase=true` | Finds the phrase "word1 word2". |
| `pagemode=bookmarks` | Shows the sidebar with the TOC. `pagemode=none` hides the sidebar with the TOC. The values `thumbs`, `attachments` and `layers` have no effect, because the viewer has no thumbnails, attachments or layers. |

Coordinates are in PDF units (1/72 inch), with the origin at the bottom left
corner of the page. Without `page`, `zoom` applies to the page on screen.

## Comments

If the PDF has comments, the sidebar has the tab **Comments**. The tab shows
the number of comments. Comments are notes, highlights, underlines, strikeouts
and other markup annotations, for example from Adobe Acrobat, Okular or the
LaTeX package pdfcomment.

- Each comment shows its author, date and page, the marked text and the text
  of the comment. Replies are below the comment that they reply to.
- A click on a comment goes to its location in the PDF and marks the location
  for a moment. **Go Back** returns to the previous location.
- A click on a comment in the PDF selects the comment in the list.
- In the list, the arrow keys, Home and End move from comment to comment.
  Enter goes to the comment in the PDF.
- Hidden annotations, links and form fields are not in the list.

The comments can be in the left sidebar, as a tab next to the table of
contents, or in a sidebar on the right. To move them to the other side, click
the button in the header of the comments. The button changes the setting
`pdfLive.comments.location`, so all PDF Live viewers move the comments. If the
workspace settings contain the setting, the button changes it there.
Otherwise, it changes the user settings.

**PDF Live: Toggle Comments** shows and hides the comments.

The viewer cannot add, change or delete comments.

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

## Print

A VS Code editor tab cannot open a print dialog. Thus the viewer prints through
your default web browser:

1. Press Ctrl+P (macOS: Cmd+P), click the printer button in the toolbar, or
   run **PDF Live: Print in Browser**.
2. The browser shows the document in its PDF viewer and opens the print
   dialog.
3. In the print dialog, select the printer, the pages and the number of copies.

- The browser prints the PDF itself, so text and lines are as sharp as in the
  PDF.
- The browser prints the version of the document that is on screen, with the
  values that you typed into form fields.
- If the browser does not open, VS Code offers to copy the address of the
  print page. Open it in a browser.
- If the print dialog does not open (for example in Firefox), click **Print**
  at the top of the page.
- If you click into the document on the print page, Ctrl+P prints the print
  page instead, and its preview shows only a note. Close the dialog and press
  Ctrl+P again, or click **Print**.
- If the browser downloads PDF files instead of showing them, open the
  download and print it from there.
- The browser asks for the password of a password-protected document again.
- The browser gets the document from a web server of the extension. The server
  accepts only connections from the same computer, and the address of each
  print page contains a random key. The server stops 10 minutes after the last
  request.
- On Linux, the server also refuses connections that other users of the same
  computer open, and connections whose user it cannot tell. In a remote
  window, this protects the remote computer only: on your computer, other
  users can connect to the forwarded port.
- In a remote window (for example SSH, WSL or a container), VS Code forwards
  the port of the server to your computer.

Ctrl+P prints only while the PDF has the keyboard focus. Elsewhere, for
example in the side bar, the panel, the tabs or another editor, Ctrl+P opens
Quick Open as usual. To use Ctrl+P for
Quick Open in the PDF too, open **Keyboard Shortcuts**, search for
`pdfLive.print` and remove the keybinding, or add this to `keybindings.json`:

```json
{ "key": "ctrl+p", "command": "-pdfLive.print" }
```

On macOS, use `cmd+p`.

## Password-protected files

VS Code asks for the password when it opens the file, and the prompt names
the file. A reload of the file uses the same password. If the prompt closes
without a password, for example when you open Quick Open, the message over
the pages has the button **Enter Password**: click it to get the prompt
again. For several password-protected files, VS Code asks for one password
after the other.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `pdfLive.defaultZoom` | `auto` | Zoom level when a PDF is opened for the first time: `auto`, `page-width`, `page-fit` or `page-actual`. |
| `pdfLive.reloadDelay` | `300` | Time in ms without further file change events before the reload starts. |
| `pdfLive.comments.location` | `left` | The sidebar that shows the comments: `left` (a tab next to the table of contents) or `right`. |

Commands: **PDF Live: Reload Document**, **PDF Live: Toggle Table of
Contents**, **PDF Live: Toggle Comments**, **PDF Live: Go Back**, **PDF Live:
Go Forward**, **PDF Live: Print in Browser**.

## Limitations

- No thumbnails. The viewer cannot save form fields, and cannot add or change
  comments.
- Printing needs a web browser that can show PDF files.
- A link in a PDF to a local file, for example `\href{other.pdf#page=3}{text}`
  in LaTeX, has no effect.
- JavaScript in PDF files is not executed.
- CMYK images with ICC profiles are converted without the profile.

## Development

To build the extension from source, run the tests or publish a release, see
[DEVELOPMENT.md](DEVELOPMENT.md).

## License

MIT, see [LICENSE](LICENSE). The extension contains pdf.js, which is under the
Apache License 2.0. The VSIX contains its license text in
`dist/webview/LICENSE-pdfjs.txt`.
