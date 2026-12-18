# PDF Live

A PDF viewer for VS Code, based on [pdf.js](https://mozilla.github.io/pdf.js/),
the PDF viewer of Firefox. Open a PDF file in VS Code and read it next to your
code, your notes or its LaTeX source.

- **Table of contents:** the sidebar shows the outline of the PDF with page
  numbers. The entry of the section in view is marked.
- **Comments:** notes, highlights and other markup of the PDF are in a list.
  A click on a comment goes to it. Add notes, mark text, reply to comments,
  and change or delete them. A save writes the comments into the PDF file.
- **Navigation:** links in the PDF, Back and Forward (also with the mouse
  buttons), page numbers, zoom (also Ctrl + mouse wheel) and find (Ctrl+F).
- **Links to a page:** a link such as `datasheet.pdf#page=12` in a Markdown
  file opens the PDF at that page.
- **Forms and print:** fill in form fields, and print the document with the
  values through your web browser (Ctrl+P).
- **Password-protected files.**
- **Live reload:** when the PDF changes on disk, for example after a LaTeX
  build, the viewer shows the new version at the same page and zoom.

PDF Live also works in Restricted Mode, in a folder that VS Code does not
trust: it runs no code from the folder, and no JavaScript in PDF files.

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

### Write comments

- **Add a note:** click **Add Note** (the speech bubble in the toolbar), then
  click on the page where the note goes. Type the text, then press
  Ctrl+Enter, click **Save** or click anywhere outside the text field.
  Escape cancels.
- **Mark text:** select text on the page. A small toolbar shows above it:
  **Highlight**, **Underline**, **Strike Out**, and **Highlight and
  Comment**, which also opens a text field for a comment.
- **Reply, edit, delete:** select a comment in the list. Its header shows the
  buttons **Reply**, **Edit** and **Delete**. A reply has **Edit** and
  **Delete**. Delete also deletes the replies to the comment.
- **Change the text:** double-click a comment or a reply in the list.

With your first comment, PDF Live asks for your name and keeps it in the
setting `pdfLive.comments.author`. Your name is the author of your comments.
In the list, the comments with your name have the mark **You**, also the ones
that you wrote with another program under the same name. Before PDF Live
changes or deletes comments of other people, it asks you.

As in a text file, the changes stay in the editor until you save them
(Ctrl+S, or auto save if it is on), and the tab shows that the file has
unsaved changes. Ctrl+Z undoes a change, also after a save while the file is
open. In a text field, Ctrl+Z undoes the typing. **File: Revert File** goes
back to the last save. PDF Live adds the changes at the end of the PDF file
(an incremental update) and keeps the rest of the file as it is. Other PDF
programs, for example Acrobat, Okular and Firefox, show the comments.

When you close VS Code with unsaved changes, VS Code keeps them, as for a
text file, and shows them again when it starts. After the restart, Ctrl+Z
cannot undo these changes: use **File: Revert File** to drop them.

If the file changes on disk while you have unsaved changes, for example after
a LaTeX build, PDF Live applies them to the new file. A change of a comment
that is not in the new file is dropped, and a message tells you. While a
build writes the file, PDF Live cannot read it: it keeps the changes for the
next version, and a text field keeps what you typed until you can send it.
Comments that you save into the output of a tool such as LaTeX are gone after
the next build: the tool writes a new file.

Encrypted PDF files (for example password-protected ones) cannot get
comments.

## Back and Forward

Before a jump to a link target in the PDF, to a TOC entry, to a typed page
number or to the target of a link such as `file.pdf#page=5`, the viewer
records the current position. To return to it, use one of:

- the arrow buttons in the toolbar,
- the Back and Forward buttons of the mouse,
- Alt+Left and Alt+Right (macOS: Ctrl+- and Ctrl+Shift+-). On Linux, VS Code's
  own keys for Go Back and Go Forward (Ctrl+Alt+- and Ctrl+Shift+-) also work.

The keys apply to the PDF only while it has a position to return to. Otherwise
they run the VS Code commands Go Back and Go Forward. The history stays when
the PDF is reloaded.

## Print

A VS Code editor tab cannot open a print dialog. Thus the viewer prints through
your default web browser:

1. Press Ctrl+P (macOS: Cmd+P), click the printer button in the toolbar, or
   run **PDF Live: Print in Browser**.
2. The browser shows the document in its PDF viewer and opens the print
   dialog.
3. In the print dialog, select the printer, the pages and the number of copies.

The browser prints the PDF itself, so text and lines are as sharp as in the
PDF. It prints the version of the document that is on screen, with the values
that you typed into form fields. For a password-protected document, the
browser asks for the password again.

If something does not work:

- If the browser does not open, VS Code offers to copy the address of the
  print page. Open it in a browser.
- If the print dialog does not open (for example in Firefox), click **Print**
  at the top of the page.
- If you click into the document on the print page, Ctrl+P prints the print
  page instead, and its preview shows only a note. Close the dialog and press
  Ctrl+P again, or click **Print**.
- If the browser downloads PDF files instead of showing them, open the
  download and print it from there.

Security:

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
Quick Open as usual. To use Ctrl+P for Quick Open in the PDF too, open
**Keyboard Shortcuts**, search for `pdfLive.print` and remove the keybinding,
or add this to `keybindings.json`:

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

## Live reload

When the PDF file changes on disk, the viewer loads it again and shows the
same page at the same position and zoom. The expanded entries of the table of
contents stay expanded. This is useful with LaTeX and other tools that write
PDF files.

- The viewer waits until the tool has written the whole file, so it does not
  show a half-written document.
- An intermediate, shorter version of the document, for example from a LaTeX
  run, does not lose your position.
- A PDF in a tab in the background reloads when the tab becomes visible.
- **PDF Live: Reload Document** reloads the file by hand.
- The setting `pdfLive.reloadDelay` sets how long the viewer waits after the
  last change of the file.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `pdfLive.defaultZoom` | `auto` | Zoom level when a PDF is opened for the first time: `auto`, `page-width`, `page-fit` or `page-actual`. |
| `pdfLive.reloadDelay` | `300` | Time in ms without further file change events before the reload starts. |
| `pdfLive.comments.location` | `left` | The sidebar that shows the comments: `left` (a tab next to the table of contents) or `right`. |
| `pdfLive.comments.author` | (empty) | Your name in the comments that you write. PDF Live asks for it with your first comment. |

Commands: **PDF Live: Reload Document**, **PDF Live: Toggle Table of
Contents**, **PDF Live: Toggle Comments**, **PDF Live: Go Back**, **PDF Live:
Go Forward**, **PDF Live: Print in Browser**.

## Limitations

- No thumbnails. The viewer cannot save form fields.
- New comments are notes and marked text (highlight, underline, strikeout):
  no drawings, text boxes or stamps.
- After a restart of VS Code, Ctrl+Z cannot undo the comment changes that
  were not saved. **File: Revert File** drops them.
- The marked area of a new highlight can be a little off the text: the text
  that you select is placed in a browser font, not in the font of the PDF.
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
