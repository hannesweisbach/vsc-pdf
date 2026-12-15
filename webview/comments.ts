import { PDFDateString, type PDFDocumentProxy } from "./pdfjs";

/** A comment: a markup annotation of the document, for example a note or a highlight. */
export interface PdfComment {
  /** ID of the annotation in the document, for example "15R". */
  readonly id: string;
  /**
   * The uid of the edit that made the annotation, while the edit is not
   * saved. The ID of such an annotation can change with the next edit.
   */
  readonly uid: string | null;
  /** The annotation that this one replies to. */
  readonly inReplyTo: string | null;
  /** 0-based. */
  readonly pageIndex: number;
  /** Rectangle on the page in PDF coordinates: [x1, y1, x2, y2]. */
  readonly rect: readonly number[];
  /** Subtype of the annotation, for example "Text" or "Highlight". */
  readonly subtype: string;
  /** Kind of annotation in words, for example "Note" or "Highlight". */
  readonly kind: string;
  readonly author: string;
  readonly text: string;
  /** Text under a highlight, underline, squiggly underline or strikeout. */
  readonly markedText: string;
  readonly date: Date | null;
  /** CSS color of the annotation. */
  readonly color: string | null;
  /** Replies, oldest first. Only a top-level comment has replies. */
  readonly replies: PdfComment[];
}

/** The fields of the annotation data of pdf.js that comments use. */
interface AnnotationData {
  id: string;
  subtype: string;
  rect: number[];
  annotationFlags?: number;
  titleObj?: { str: string };
  contentsObj?: { str: string };
  modificationDate?: string | null;
  creationDate?: string | null;
  inReplyTo?: string | null;
  replyType?: string;
  color?: ArrayLike<number> | null;
  overlaidText?: string;
}

/** The markup annotations (PDF 2.0, 12.5.6.2), by subtype. */
const KINDS: Record<string, string> = {
  Text: "Note",
  FreeText: "Text box",
  Line: "Line",
  Square: "Rectangle",
  Circle: "Ellipse",
  Polygon: "Polygon",
  PolyLine: "Polyline",
  Highlight: "Highlight",
  Underline: "Underline",
  Squiggly: "Squiggly underline",
  StrikeOut: "Strikeout",
  Stamp: "Stamp",
  Caret: "Insertion",
  Ink: "Drawing",
  FileAttachment: "Attachment",
  Sound: "Sound",
  Redact: "Redaction",
};

/** Annotation flags Hidden and NoView: the annotation is not on the page. */
const NOT_SHOWN_FLAGS = 0x02 | 0x20;
/** Number of pages whose annotations are requested at the same time. */
const PAGES_AT_ONCE = 8;

/**
 * The comments of the document, sorted by position. A reply (an annotation
 * with /IRT) is in the replies of the top-level comment of its thread. A
 * top-level comment that is not on the page (flag Hidden or NoView) is left
 * out, with its replies. A group (/RT /Group) is one comment.
 */
export async function loadComments(pdfDocument: PDFDocumentProxy, uids: Readonly<Record<string, string>> = {}): Promise<PdfComment[]> {
  const found: { data: AnnotationData; pageIndex: number }[] = [];
  for (let start = 0; start < pdfDocument.numPages; start += PAGES_AT_ONCE) {
    const end = Math.min(pdfDocument.numPages, start + PAGES_AT_ONCE);
    const pages = await Promise.all(
      Array.from({ length: end - start }, async (_, i) => {
        const pageIndex = start + i;
        try {
          const page = await pdfDocument.getPage(pageIndex + 1);
          // The same intent as the viewer, so that pdf.js reads the annotations once.
          return { pageIndex, annotations: (await page.getAnnotations({ intent: "display" })) as AnnotationData[] };
        } catch {
          // A page that cannot be read has no comments.
          return { pageIndex, annotations: [] };
        }
      }),
    );
    for (const { pageIndex, annotations } of pages) {
      for (const data of annotations) {
        // Own keys only: "constructor" is not a kind of comment.
        if (Object.hasOwn(KINDS, data.subtype) && data.replyType !== "Group") {
          found.push({ data, pageIndex });
        }
      }
    }
  }
  return threads(found, uids);
}

function threads(found: { data: AnnotationData; pageIndex: number }[], uids: Readonly<Record<string, string>>): PdfComment[] {
  const byId = new Map<string, { data: AnnotationData; comment: PdfComment }>();
  for (const { data, pageIndex } of found) {
    byId.set(data.id, { data, comment: toComment(data, pageIndex, uids[data.id] ?? null) });
  }
  /** The first annotation of the thread of `data`. */
  const rootOf = (data: AnnotationData) => {
    let root = byId.get(data.id)!;
    // The limit stops at a loop of replies.
    for (let depth = 0; depth < 100 && root.data.inReplyTo; depth++) {
      const parent = byId.get(root.data.inReplyTo);
      if (!parent) {
        break;
      }
      root = parent;
    }
    return root;
  };
  const comments: PdfComment[] = [];
  for (const { data, comment } of byId.values()) {
    const root = rootOf(data);
    if (((root.data.annotationFlags ?? 0) & NOT_SHOWN_FLAGS) !== 0) {
      continue;
    }
    if (root.comment === comment) {
      comments.push(comment);
    } else {
      root.comment.replies.push(comment);
    }
  }
  for (const comment of comments) {
    comment.replies.sort((a, b) => (a.date?.getTime() ?? 0) - (b.date?.getTime() ?? 0));
  }
  // Page by page, from top to bottom, then from left to right.
  return comments.sort(
    (a, b) =>
      a.pageIndex - b.pageIndex ||
      Math.max(b.rect[1], b.rect[3]) - Math.max(a.rect[1], a.rect[3]) ||
      Math.min(a.rect[0], a.rect[2]) - Math.min(b.rect[0], b.rect[2]),
  );
}

function toComment(data: AnnotationData, pageIndex: number, uid: string | null): PdfComment {
  const color = data.color && data.color.length === 3 ? `rgb(${data.color[0]} ${data.color[1]} ${data.color[2]})` : null;
  const date = data.modificationDate || data.creationDate;
  return {
    id: data.id,
    uid,
    inReplyTo: data.inReplyTo ?? null,
    pageIndex,
    rect: data.rect,
    subtype: data.subtype,
    kind: KINDS[data.subtype],
    author: (data.titleObj?.str ?? "").trim(),
    // PDF text uses CR for line breaks.
    text: (data.contentsObj?.str ?? "").replace(/\r\n?/g, "\n").trim(),
    markedText: (data.overlaidText ?? "").replace(/\s+/g, " ").trim(),
    date: date ? PDFDateString.toDateObject(date) : null,
    color,
    replies: [],
  };
}


/** An annotation in an edit: one of the file (its ID) or one of an edit that is not saved (its uid). */
export type CommentRef = { id: string } | { uid: string };

export type MarkupSubtype = "Highlight" | "Underline" | "StrikeOut";

/**
 * An edit as the extension takes it, see EditRequest in
 * src/commentEditing.ts. `authors`: the authors of the comments that the
 * edit changes or deletes, so that the extension can ask before it changes
 * comments of other people.
 */
export type CommentEditRequest =
  | { kind: "note"; pageIndex: number; x: number; y: number; text: string }
  | { kind: "reply"; target: CommentRef; text: string }
  | { kind: "markup"; subtype: MarkupSubtype; pageIndex: number; quadPoints: number[]; text: string }
  | { kind: "edit"; target: CommentRef; text: string; authors: string[] }
  | { kind: "delete"; target: CommentRef; authors: string[] };

export function commentRef(comment: PdfComment): CommentRef {
  return comment.uid ? { uid: comment.uid } : { id: comment.id };
}

/** Identifies a comment across reloads: the ID of a new annotation can change, its uid does not. */
function keyOf(comment: PdfComment): string {
  return comment.uid ?? comment.id;
}

/**
 * Identifies a comment of the file across files: in a new build, it can have
 * another ID, and the ID can be another comment.
 */
function identityOf(comment: PdfComment): string {
  return JSON.stringify([comment.subtype, comment.author, comment.text]);
}

/** Time until a text field whose edit the extension has made closes, if the list does not show the edit. */
const DONE_WAIT_MS = 3000;
/** Time until it closes also without a new list. */
const DONE_TIMEOUT_MS = 30000;

/**
 * The pointer is on a scroll bar of `element`. A click there scrolls, for
 * example to read the page while the user writes a comment.
 */
function onScrollbar(element: Element, event: PointerEvent): boolean {
  if (!(element instanceof HTMLElement) || (element.clientWidth === 0 && element.clientHeight === 0)) {
    // An inline element has no scroll bars.
    return false;
  }
  const rect = element.getBoundingClientRect();
  const x = event.clientX - rect.left - element.clientLeft;
  const y = event.clientY - rect.top - element.clientTop;
  return (
    (element.scrollHeight > element.clientHeight && x >= element.clientWidth) ||
    (element.scrollWidth > element.clientWidth && y >= element.clientHeight)
  );
}

/** A new comment that is not sent yet: a card with a text field at the top of the list. */
export interface CommentDraft {
  /** Kind of the comment in words, for example "Note". */
  kind: string;
  pageIndex: number;
  markedText: string;
  /** The text field may stay empty. */
  textOptional: boolean;
  request(text: string): CommentEditRequest;
  /** The extension has made the edit of request(). */
  sent?(uid: string): void;
  /** The draft has closed: sent or cancelled. */
  closed(): void;
}

export interface CommentsCallbacks {
  /** The user activated a comment (click, Enter). */
  navigate(comment: PdfComment): void;
  /**
   * Sends an edit to the extension. Resolves with the uid of the edit, or
   * null if the extension did not make it. `save`: then save the file.
   */
  edit(request: CommentEditRequest, save: boolean): Promise<string | null>;
  /** The list changed in a way that the sidebar shows: a draft opened or closed. */
  changed(): void;
}

/** A text field in the list: a change of a comment, a reply, or a new comment. */
interface Editor {
  mode: "edit" | "reply" | "draft";
  /** Edit: the key of the comment. Reply: the key of the comment of the thread. */
  key: string | null;
  /** The identity (identityOf) of the comment of `key` if it is a comment of the file: its ID is valid for one base. */
  identity: string | null;
  draft: CommentDraft | null;
  element: HTMLElement;
  textarea: HTMLTextAreaElement;
  buttons: HTMLButtonElement[];
  initial: string;
  busy: boolean;
  /**
   * The extension has made the edit: the comment to wait for, and its text
   * (null: any). The text field closes when the list shows it.
   */
  done: {
    key: string;
    text: string | null;
    timer: ReturnType<typeof setTimeout>;
    /** The wait is over: the next list closes the text field, also if it does not show the edit. */
    expired: boolean;
  } | null;
}

const ACTION_ICONS = {
  reply: "M6.5 4 2.5 8l4 4M2.5 8h7a4 4 0 0 1 4 4v1",
  edit: "M10.5 2.5l3 3-8 8h-3v-3zM9 4l3 3",
  delete: "M2.5 4.5h11M6 4.5v-2h4v2M4 4.5l.7 9h6.6l.7-9M6.7 7v4.5M9.3 7v4.5",
};

/** The list of comments in the sidebar. */
export class CommentsView {
  private comments: PdfComment[] = [];
  private elements: HTMLElement[] = [];
  private byElement = new WeakMap<Element, PdfComment>();
  /** All comments and replies, by key. */
  private byKey = new Map<string, PdfComment>();
  /** Key of the selected comment. It stays selected after a reload if the new document has it. */
  private selectedId: string | null = null;
  /** Key of the comment in the tab order (roving tabindex). */
  private focusedId: string | null = null;
  /** Key of a comment or reply to select when it is in the list: the comment of the last edit. */
  private pendingSelect: string | null = null;
  /** The comment of `pendingSelect` gets the focus: its text field had it. */
  private pendingFocus = false;
  /** The scroll position, also while the list is hidden. */
  private scrollTop = 0;
  private readonly dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
  /** The name of the user in comments: the setting pdfLive.comments.author. */
  private author = "";
  private editable = false;
  private editor: Editor | null = null;
  /** The base of the comments in the list (see DocumentContent in the extension). */
  private base: number | null = null;

  constructor(
    private readonly container: HTMLElement,
    private readonly callbacks: CommentsCallbacks,
  ) {
    container.addEventListener("click", (event) => this.onClick(event));
    container.addEventListener("dblclick", (event) => this.onDoubleClick(event));
    // The second click of a double click opens a text field: it does not select a word.
    container.addEventListener("mousedown", (event) => {
      if (event.detail > 1 && this.editTargetOf(event)) {
        event.preventDefault();
      }
    });
    // In the capture phase: before the click does something with the list.
    document.addEventListener("pointerdown", (event) => this.onPointerDown(event), true);
    container.addEventListener("keydown", (event) => this.onKeyDown(event));
    container.addEventListener("focusin", (event) => {
      const comment = this.commentFromEvent(event);
      if (comment) {
        this.setFocused(keyOf(comment), false);
      }
    });
    container.addEventListener("scroll", () => (this.scrollTop = container.scrollTop), { passive: true });
  }

  /** Number of top-level comments. */
  get count(): number {
    return this.comments.length;
  }

  /** A new comment is in the list, not sent yet. */
  get hasDraft(): boolean {
    return this.editor?.mode === "draft";
  }

  /**
   * Replaces the list. The selection, the scroll position and an open text
   * field stay. `base`: the base of the comments, if it is a new list.
   */
  setComments(comments: PdfComment[], base: number | null = this.base): void {
    const newList = comments !== this.comments;
    const active = document.activeElement;
    const editorHadFocus = this.editor !== null && this.editor.element.contains(active);
    const hadFocus = !editorHadFocus && this.container.contains(active);
    this.comments = comments;
    this.byElement = new WeakMap();
    this.byKey = new Map();
    for (const comment of comments) {
      for (const c of [comment, ...comment.replies]) {
        this.byKey.set(keyOf(c), c);
      }
    }
    if (base !== this.base) {
      this.base = base;
      this.followEditor();
    }
    // The comment of a text field can be gone, for example after a new build of the file.
    const gone = this.editor && this.editor.mode !== "draft" && !this.byKey.has(this.editor.key!);
    const done = this.editor !== null && (this.isDone(this.editor) || (newList && this.editor.done?.expired === true));
    const draftClosed = this.editor?.draft != null && (gone || done);
    if (this.editor && (gone || done)) {
      this.finishEditor();
    }
    this.elements = comments.map((comment) => {
      const element = this.render(comment);
      this.byElement.set(element, comment);
      return element;
    });
    this.container.replaceChildren(...this.elements);
    if (this.editor?.mode === "draft") {
      this.container.prepend(this.renderDraft(this.editor));
    }
    const pending = this.pendingSelect !== null ? this.threadOf(this.pendingSelect) : undefined;
    if (pending) {
      this.pendingSelect = null;
      this.selectedId = keyOf(pending);
      this.focusedId = keyOf(pending);
    }
    if (!comments.some((c) => keyOf(c) === this.selectedId)) {
      this.selectedId = null;
    }
    this.updateSelection();
    const focused = comments.find((c) => keyOf(c) === this.focusedId) ?? comments[0];
    if (focused) {
      this.setFocused(keyOf(focused), hadFocus || (pending !== undefined && this.pendingFocus));
    }
    this.restoreScroll();
    if (pending) {
      this.elementOf(pending)?.scrollIntoView({ block: "nearest" });
    }
    if (editorHadFocus) {
      this.editor?.textarea.focus({ preventScroll: true });
    }
    if (draftClosed) {
      this.callbacks.changed();
    }
  }

  /**
   * A new base: the text field of a comment of the file goes to the comment
   * with its identity. If none or several have it, the comment is gone.
   */
  private followEditor(): void {
    const editor = this.editor;
    if (!editor?.identity || editor.done) {
      return;
    }
    const comment = this.byKey.get(editor.key!);
    if (comment && identityOf(comment) === editor.identity) {
      return;
    }
    const matches = [...this.byKey.values()].filter((c) => !c.uid && identityOf(c) === editor.identity);
    const match = matches.length === 1 ? matches[0] : undefined;
    // A reply goes to a comment at the top of a thread.
    const valid = match !== undefined && (editor.mode === "edit" || this.threadOf(keyOf(match)) === match);
    editor.key = valid ? keyOf(match) : "";
  }

  /** Sets the name of the user: comments with this author are the own comments. */
  setAuthor(author: string): void {
    if (author !== this.author) {
      this.author = author;
      this.setComments(this.comments);
    }
  }

  /**
   * Whether the user can change the comments of the document. A text field
   * with text that the user has typed stays open, for example while a build
   * writes the file: it can send the text when the file takes comments again.
   */
  setEditable(editable: boolean): void {
    if (editable !== this.editable) {
      this.editable = editable;
      const editor = this.editor;
      if (!editable && editor && !editor.busy && !editor.done && editor.textarea.value.trim() === editor.initial) {
        this.closeEditor();
        return;
      }
      if (editor) {
        this.updateEditorState(editor);
      }
      this.setComments(this.comments);
    }
  }

  /**
   * Opens a text field for a new comment at the top of the list. Returns
   * false if a text field with changed text is open: that text field gets
   * the focus.
   */
  openDraft(draft: CommentDraft): boolean {
    if (!this.closeUnchangedEditor()) {
      return false;
    }
    this.editor = this.createEditor("draft", null, draft, "", draft.textOptional ? "Comment (optional)" : "Comment");
    this.setComments(this.comments);
    this.callbacks.changed();
    this.container.scrollTop = 0;
    this.editor.textarea.focus({ preventScroll: true });
    return true;
  }

  /**
   * Selects the comment of an annotation on the page: the first of `ids` that
   * is a comment or a reply. Returns false if none is.
   */
  selectAnnotation(ids: string[], scroll: boolean): boolean {
    for (const id of ids) {
      const comment = this.comments.find((c) => c.id === id || c.replies.some((r) => r.id === id));
      if (comment) {
        this.select(comment);
        this.setFocused(keyOf(comment), false);
        if (scroll) {
          this.elementOf(comment)?.scrollIntoView({ block: "nearest" });
        }
        return true;
      }
    }
    return false;
  }

  /** Sets the scroll position again, for example after the list was hidden. */
  restoreScroll(): void {
    this.container.scrollTop = this.scrollTop;
  }

  private render(comment: PdfComment): HTMLElement {
    const element = document.createElement("div");
    element.className = "pr-comment";
    element.setAttribute("role", "option");
    element.tabIndex = -1;
    element.title = comment.kind;
    if (comment.color) {
      element.style.setProperty("--pr-comment-color", comment.color);
    }
    const page = document.createElement("span");
    page.className = "pr-comment-page";
    page.textContent = String(comment.pageIndex + 1);
    page.title = `Page ${comment.pageIndex + 1}`;
    element.append(this.renderBody(comment, page, true));
    for (const reply of comment.replies) {
      const replyElement = document.createElement("div");
      replyElement.className = "pr-comment-reply";
      replyElement.dataset.key = keyOf(reply);
      replyElement.append(this.renderBody(reply, null, false));
      element.append(replyElement);
    }
    if (this.editor?.mode === "reply" && this.editor.key === keyOf(comment)) {
      element.append(this.editor.element);
    }
    return element;
  }

  /** Author and date, marked text, text. Without an author, the kind is in its place; without a text, below it. */
  private renderBody(comment: PdfComment, page: HTMLElement | null, top: boolean): DocumentFragment {
    const fragment = document.createDocumentFragment();
    const head = document.createElement("div");
    head.className = "pr-comment-head";
    const author = document.createElement("span");
    author.className = "pr-comment-author";
    author.textContent = comment.author || comment.kind;
    head.append(author);
    if (this.isOwn(comment)) {
      head.append(this.ownBadge());
    }
    if (comment.date) {
      const date = document.createElement("span");
      date.className = "pr-comment-date";
      date.textContent = this.dateFormat.format(comment.date);
      head.append(date);
    }
    if (this.editable) {
      head.append(this.renderActions(comment, top));
    }
    if (page) {
      head.append(page);
    }
    fragment.append(head);
    if (comment.markedText) {
      const marked = document.createElement("div");
      marked.className = "pr-comment-marked";
      marked.dir = "auto";
      marked.textContent = comment.markedText;
      fragment.append(marked);
    }
    if (this.editor?.mode === "edit" && this.editor.key === keyOf(comment)) {
      fragment.append(this.editor.element);
    } else if (comment.text) {
      const text = document.createElement("div");
      text.className = "pr-comment-text";
      text.dir = "auto";
      text.textContent = comment.text;
      fragment.append(text);
    } else if (comment.author) {
      const kind = document.createElement("div");
      kind.className = "pr-comment-kind";
      kind.textContent = comment.kind;
      fragment.append(kind);
    }
    return fragment;
  }

  private ownBadge(): HTMLElement {
    const badge = document.createElement("span");
    badge.className = "pr-comment-own";
    badge.textContent = "You";
    badge.title = "Your comment: its author is your name in the setting pdfLive.comments.author.";
    return badge;
  }

  private renderActions(comment: PdfComment, top: boolean): HTMLElement {
    const actions = document.createElement("span");
    actions.className = "pr-comment-actions";
    const add = (action: keyof typeof ACTION_ICONS, label: string, title = label) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "pr-icon-button pr-comment-action";
      button.dataset.action = action;
      button.dataset.key = keyOf(comment);
      button.title = title;
      button.setAttribute("aria-label", label);
      button.tabIndex = -1;
      button.innerHTML = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="${ACTION_ICONS[action]}"/></svg>`;
      actions.append(button);
    };
    if (top) {
      add("reply", "Reply");
    }
    add("edit", "Edit", "Edit (Double-Click)");
    add("delete", top && comment.replies.length > 0 ? "Delete with Replies" : "Delete");
    return actions;
  }

  private renderDraft(editor: Editor): HTMLElement {
    const draft = editor.draft!;
    const card = document.createElement("div");
    card.className = "pr-comment pr-comment-draft";
    card.setAttribute("role", "group");
    card.setAttribute("aria-label", `New ${draft.kind.toLowerCase()}`);
    const head = document.createElement("div");
    head.className = "pr-comment-head";
    const author = document.createElement("span");
    author.className = "pr-comment-author";
    author.textContent = `New ${draft.kind.toLowerCase()}`;
    const page = document.createElement("span");
    page.className = "pr-comment-page";
    page.textContent = String(draft.pageIndex + 1);
    page.title = `Page ${draft.pageIndex + 1}`;
    head.append(author, page);
    card.append(head);
    if (draft.markedText) {
      const marked = document.createElement("div");
      marked.className = "pr-comment-marked";
      marked.dir = "auto";
      marked.textContent = draft.markedText;
      card.append(marked);
    }
    card.append(editor.element);
    return card;
  }

  private isOwn(comment: PdfComment): boolean {
    return this.author !== "" && comment.author === this.author;
  }

  private createEditor(mode: Editor["mode"], key: string | null, draft: CommentDraft | null, initial: string, label: string): Editor {
    const element = document.createElement("div");
    element.className = "pr-comment-editor";
    const textarea = document.createElement("textarea");
    textarea.value = initial;
    textarea.rows = 3;
    textarea.placeholder = label;
    textarea.setAttribute("aria-label", label);
    textarea.dir = "auto";
    const row = document.createElement("div");
    row.className = "pr-comment-editor-buttons";
    const button = (text: string, title: string, secondary: boolean, run: () => void) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = secondary ? "pr-button pr-button-secondary" : "pr-button";
      b.textContent = text;
      b.title = title;
      b.addEventListener("click", run);
      return b;
    };
    const buttons = [
      button(mode === "reply" ? "Reply" : "Save", "Ctrl+Enter", false, () => void this.submit(false)),
      button("Cancel", "Escape", true, () => this.cancelEditor()),
    ];
    row.append(...buttons);
    element.append(textarea, row);
    textarea.addEventListener("keydown", (event) => {
      const mod = event.ctrlKey || event.metaKey;
      if (event.key === "Enter" && mod) {
        event.preventDefault();
        event.stopPropagation();
        void this.submit(false);
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        this.cancelEditor();
      } else if (mod && !event.altKey && event.key.toLowerCase() === "s") {
        // Save the comment, then the file: VS Code would save the file
        // without it. With nothing to send, VS Code gets the key and saves.
        const editor = this.editor;
        if (editor?.textarea === textarea && !editor.busy && this.hasEdit(editor)) {
          event.preventDefault();
          event.stopPropagation();
          void this.submit(true);
        }
      }
    });
    const comment = key !== null ? this.byKey.get(key) : undefined;
    const identity = comment && !comment.uid ? identityOf(comment) : null;
    return { mode, key, identity, draft, element, textarea, buttons, initial, busy: false, done: null };
  }

  /**
   * Closes a text field whose text the user has not changed, or whose edit the
   * extension has made. Returns false if one with changed text stays open.
   */
  private closeUnchangedEditor(): boolean {
    const editor = this.editor;
    if (!editor) {
      return true;
    }
    if (!editor.done && (editor.busy || editor.textarea.value.trim() !== editor.initial)) {
      editor.textarea.focus();
      editor.element.scrollIntoView({ block: "nearest" });
      return false;
    }
    this.closeEditor();
    return true;
  }

  private openEditor(mode: "edit" | "reply", comment: PdfComment): void {
    const previous = this.editor?.done;
    if (!this.closeUnchangedEditor()) {
      return;
    }
    // The list can still show the text from before the last edit of this comment.
    const text = previous?.key === keyOf(comment) && previous.text !== null ? previous.text : comment.text;
    const label = mode === "reply" ? "Reply" : "Comment";
    this.editor = this.createEditor(mode, keyOf(comment), null, mode === "edit" ? text : "", label);
    this.setComments(this.comments);
    const textarea = this.editor.textarea;
    textarea.focus({ preventScroll: true });
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    this.editor.element.scrollIntoView({ block: "nearest" });
  }

  private cancelEditor(): void {
    const editor = this.editor;
    if (!editor || editor.busy) {
      return;
    }
    const key = editor.key;
    this.closeEditor();
    // The focus goes back to the comment.
    const comment = key !== null ? this.threadOf(key) : this.comments.find((c) => keyOf(c) === this.focusedId);
    if (comment) {
      this.setFocused(keyOf(comment), true);
    }
  }

  private closeEditor(): void {
    const editor = this.editor;
    if (!editor) {
      return;
    }
    this.finishEditor();
    this.setComments(this.comments);
    if (editor.draft) {
      this.callbacks.changed();
    }
  }

  /** Closes the text field without a new list. */
  private finishEditor(): void {
    const editor = this.editor;
    if (!editor) {
      return;
    }
    this.editor = null;
    clearTimeout(editor.done?.timer);
    editor.element.remove();
    editor.draft?.closed();
  }

  /** The list shows the result of the edit of the text field. */
  private isDone(editor: Editor): boolean {
    const comment = editor.done && this.byKey.get(editor.done.key);
    return comment !== null && comment !== undefined && (editor.done!.text === null || comment.text === editor.done!.text);
  }

  /**
   * The text field has something to send: a click outside it sends it. A new
   * comment whose text may stay empty always has.
   */
  private hasEdit(editor: Editor): boolean {
    if (!this.editable) {
      return false;
    }
    const text = editor.textarea.value.trim();
    switch (editor.mode) {
      case "draft":
        return text !== "" || editor.draft!.textOptional;
      case "reply":
        return text !== "" && this.byKey.has(editor.key!);
      case "edit":
        return text !== editor.initial && this.byKey.has(editor.key!);
    }
  }

  /**
   * A click outside the text field is a click on its first button, Save or
   * Reply. A text field with nothing to send closes.
   */
  private onPointerDown(event: PointerEvent): void {
    const editor = this.editor;
    const target = event.target;
    // While the file takes no comments, the text field keeps its text.
    if (!editor || editor.busy || !this.editable || event.button !== 0 || !event.isPrimary || !(target instanceof Element)) {
      return;
    }
    // The card of a new comment is its text field with a heading.
    const inside = editor.mode === "draft" ? editor.element.closest(".pr-comment-draft") : editor.element;
    if (inside?.contains(target) || onScrollbar(target, event)) {
      return;
    }
    if (this.hasEdit(editor)) {
      void this.submit(false, true);
      return;
    }
    // After the click: the list is rendered anew when the text field closes,
    // and the click, maybe a double click on another comment, goes to the
    // element that the pointer went down on.
    window.addEventListener(
      "pointerup",
      () =>
        setTimeout(() => {
          if (this.editor === editor && !editor.busy && !this.hasEdit(editor)) {
            this.closeEditor();
          }
        }),
      { once: true, capture: true },
    );
  }

  /**
   * Sends the text of the text field. `save`: then save the file. `away`: the
   * user clicked outside the text field, so the list does not select the
   * comment, and the focus stays where the user clicked.
   */
  private async submit(save: boolean, away = false): Promise<void> {
    const editor = this.editor;
    if (!editor || editor.busy || !this.editable) {
      return;
    }
    const text = editor.textarea.value.trim();
    let request: CommentEditRequest;
    if (editor.mode === "draft") {
      if (!text && !editor.draft!.textOptional) {
        editor.textarea.focus();
        return;
      }
      request = editor.draft!.request(text);
    } else {
      const comment = this.byKey.get(editor.key!);
      if (!comment) {
        this.closeEditor();
        return;
      }
      if (editor.mode === "reply") {
        if (!text) {
          editor.textarea.focus();
          return;
        }
        request = { kind: "reply", target: commentRef(comment), text };
      } else {
        if (text === editor.initial) {
          this.cancelEditor();
          return;
        }
        request = { kind: "edit", target: commentRef(comment), text, authors: [comment.author] };
      }
    }
    this.setBusy(editor, true);
    const uid = await this.callbacks.edit(request, save);
    if (this.editor !== editor) {
      return;
    }
    if (uid === null) {
      this.setBusy(editor, false);
      editor.textarea.focus();
      return;
    }
    editor.draft?.sent?.(uid);
    // The extension sends the changed document. The text field stays until the
    // list shows the comment, so that the text does not vanish meanwhile. Then
    // the list selects the comment, unless the user clicked elsewhere.
    const key = editor.mode === "edit" ? editor.key! : uid;
    if (!away) {
      this.pendingSelect = key;
      this.pendingFocus = editor.element.contains(document.activeElement);
    }
    // In case the list does not show the text as it was sent: after a wait,
    // the next list closes the text field. A list from before it would show
    // the old text.
    const close = () => {
      if (this.editor === editor) {
        this.closeEditor();
      }
    };
    editor.done = {
      key,
      text: editor.mode === "edit" ? text : null,
      timer: setTimeout(() => {
        if (editor.done) {
          editor.done.expired = true;
          editor.done.timer = setTimeout(close, DONE_TIMEOUT_MS - DONE_WAIT_MS);
        }
      }, DONE_WAIT_MS),
      expired: false,
    };
    if (this.isDone(editor)) {
      this.closeEditor();
    }
  }

  private setBusy(editor: Editor, busy: boolean): void {
    editor.busy = busy;
    this.updateEditorState(editor);
  }

  /** Busy: all is disabled. While the file takes no comments, the text can change but not be sent. */
  private updateEditorState(editor: Editor): void {
    editor.textarea.readOnly = editor.busy;
    editor.buttons.forEach((button, i) => {
      button.disabled = editor.busy || (i === 0 && !this.editable);
    });
    editor.element.title = this.editable ? "" : "The file takes no comments now. The text stays until it does.";
  }

  /** The top-level comment of the comment or reply with this key. */
  private threadOf(key: string): PdfComment | undefined {
    return this.comments.find((c) => keyOf(c) === key || c.replies.some((r) => keyOf(r) === key));
  }

  /** `comment` and the replies to it, also the replies to them. */
  private withReplies(comment: PdfComment): PdfComment[] {
    const thread = this.threadOf(keyOf(comment));
    if (!thread || thread === comment) {
      return [comment, ...comment.replies];
    }
    const result = [comment];
    for (let i = 0; i < result.length; i++) {
      result.push(...thread.replies.filter((r) => r.inReplyTo === result[i].id && !result.includes(r)));
    }
    return result;
  }

  private onAction(button: HTMLButtonElement): void {
    const comment = this.byKey.get(button.dataset.key ?? "");
    const thread = comment && this.threadOf(keyOf(comment));
    if (!comment || !thread) {
      return;
    }
    this.select(thread);
    switch (button.dataset.action) {
      case "reply":
        this.openEditor("reply", thread);
        break;
      case "edit":
        this.openEditor("edit", comment);
        break;
      case "delete": {
        const authors = this.withReplies(comment).map((c) => c.author);
        void this.callbacks.edit({ kind: "delete", target: commentRef(comment), authors }, false);
        break;
      }
    }
  }

  private elementOf(comment: PdfComment): HTMLElement | undefined {
    return this.elements[this.comments.indexOf(comment)];
  }

  private select(comment: PdfComment): void {
    this.selectedId = keyOf(comment);
    this.updateSelection();
  }

  private updateSelection(): void {
    this.comments.forEach((comment, i) => this.elements[i].setAttribute("aria-selected", String(keyOf(comment) === this.selectedId)));
  }

  /** Roving tabindex: only the focused comment and its buttons are in the tab order. */
  private setFocused(key: string, moveFocus: boolean): void {
    this.focusedId = key;
    this.comments.forEach((comment, i) => {
      const element = this.elements[i];
      const focused = keyOf(comment) === key;
      element.tabIndex = focused ? 0 : -1;
      for (const button of element.querySelectorAll<HTMLButtonElement>(".pr-comment-action")) {
        button.tabIndex = focused ? 0 : -1;
      }
      if (focused && moveFocus) {
        element.focus({ preventScroll: true });
        element.scrollIntoView({ block: "nearest" });
      }
    });
  }

  private commentFromEvent(event: Event): PdfComment | null {
    const element = (event.target as Element | null)?.closest(".pr-comment");
    return element ? (this.byElement.get(element) ?? null) : null;
  }

  private activate(comment: PdfComment): void {
    this.select(comment);
    this.callbacks.navigate(comment);
  }

  private onClick(event: MouseEvent): void {
    const target = event.target as Element | null;
    if (target?.closest(".pr-comment-editor, .pr-comment-draft")) {
      return;
    }
    const button = target?.closest<HTMLButtonElement>("button[data-action]");
    if (button) {
      this.onAction(button);
      return;
    }
    const comment = this.commentFromEvent(event);
    // A click that ends a text selection, for example to copy the text of a comment, does not jump.
    if (comment && document.getSelection()?.isCollapsed !== false) {
      this.setFocused(keyOf(comment), true);
      this.activate(comment);
    }
  }

  /** The comment or reply whose text a double click on the target of `event` changes. */
  private editTargetOf(event: MouseEvent): PdfComment | null {
    const target = event.target as Element | null;
    if (!this.editable || !target?.closest || target.closest(".pr-comment-editor, .pr-comment-draft, button")) {
      return null;
    }
    const reply = target.closest<HTMLElement>(".pr-comment-reply");
    return reply ? (this.byKey.get(reply.dataset.key ?? "") ?? null) : this.commentFromEvent(event);
  }

  private onDoubleClick(event: MouseEvent): void {
    const comment = this.editTargetOf(event);
    const thread = comment && this.threadOf(keyOf(comment));
    if (comment && thread) {
      this.select(thread);
      this.openEditor("edit", comment);
    }
  }

  private onKeyDown(event: KeyboardEvent): void {
    // Keys in a text field or on a button are theirs.
    if ((event.target as Element | null)?.closest("textarea, input, button")) {
      return;
    }
    const index = this.comments.findIndex((c) => keyOf(c) === this.focusedId);
    if (index < 0) {
      return;
    }
    let next = index;
    switch (event.key) {
      case "ArrowDown":
        next = Math.min(this.comments.length - 1, index + 1);
        break;
      case "ArrowUp":
        next = Math.max(0, index - 1);
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = this.comments.length - 1;
        break;
      case "Enter":
      case " ":
        this.activate(this.comments[index]);
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (next !== index) {
      this.setFocused(keyOf(this.comments[next]), true);
    }
  }
}
