import { PDFDateString, type PDFDocumentProxy } from "./pdfjs";

/** A comment: a markup annotation of the document, for example a note or a highlight. */
export interface PdfComment {
  /** ID of the annotation in the document, for example "15R". */
  readonly id: string;
  /** 0-based. */
  readonly pageIndex: number;
  /** Rectangle on the page in PDF coordinates: [x1, y1, x2, y2]. */
  readonly rect: readonly number[];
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
export async function loadComments(pdfDocument: PDFDocumentProxy): Promise<PdfComment[]> {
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
        if (data.subtype in KINDS && data.replyType !== "Group") {
          found.push({ data, pageIndex });
        }
      }
    }
  }
  return threads(found);
}

function threads(found: { data: AnnotationData; pageIndex: number }[]): PdfComment[] {
  const byId = new Map<string, { data: AnnotationData; comment: PdfComment }>();
  for (const { data, pageIndex } of found) {
    byId.set(data.id, { data, comment: toComment(data, pageIndex) });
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

function toComment(data: AnnotationData, pageIndex: number): PdfComment {
  const color = data.color && data.color.length === 3 ? `rgb(${data.color[0]} ${data.color[1]} ${data.color[2]})` : null;
  const date = data.modificationDate || data.creationDate;
  return {
    id: data.id,
    pageIndex,
    rect: data.rect,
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

export interface CommentsCallbacks {
  /** The user activated a comment (click, Enter). */
  navigate(comment: PdfComment): void;
}

/** The list of comments in the sidebar. */
export class CommentsView {
  private comments: PdfComment[] = [];
  private elements: HTMLElement[] = [];
  private byElement = new WeakMap<Element, PdfComment>();
  /** ID of the selected comment. It stays selected after a reload if the new document has it. */
  private selectedId: string | null = null;
  /** ID of the comment in the tab order (roving tabindex). */
  private focusedId: string | null = null;
  /** The scroll position, also while the list is hidden. */
  private scrollTop = 0;
  private readonly dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

  constructor(
    private readonly container: HTMLElement,
    private readonly callbacks: CommentsCallbacks,
  ) {
    container.addEventListener("click", (event) => this.onClick(event));
    container.addEventListener("keydown", (event) => this.onKeyDown(event));
    container.addEventListener("focusin", (event) => {
      const comment = this.commentFromEvent(event);
      if (comment) {
        this.setFocused(comment.id, false);
      }
    });
    container.addEventListener("scroll", () => (this.scrollTop = container.scrollTop), { passive: true });
  }

  /** Number of top-level comments. */
  get count(): number {
    return this.comments.length;
  }

  /** Replaces the list. The selection and the scroll position stay. */
  setComments(comments: PdfComment[]): void {
    const hadFocus = this.container.contains(document.activeElement);
    this.comments = comments;
    this.byElement = new WeakMap();
    this.elements = comments.map((comment) => {
      const element = this.render(comment);
      this.byElement.set(element, comment);
      return element;
    });
    this.container.replaceChildren(...this.elements);
    if (!comments.some((c) => c.id === this.selectedId)) {
      this.selectedId = null;
    }
    this.updateSelection();
    const focused = comments.find((c) => c.id === this.focusedId) ?? comments[0];
    if (focused) {
      this.setFocused(focused.id, hadFocus);
    }
    this.restoreScroll();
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
        this.setFocused(comment.id, false);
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
    element.append(this.renderBody(comment, page));
    for (const reply of comment.replies) {
      const replyElement = document.createElement("div");
      replyElement.className = "pr-comment-reply";
      replyElement.append(this.renderBody(reply, null));
      element.append(replyElement);
    }
    return element;
  }

  /** Author and date, marked text, text. Without an author, the kind is in its place; without a text, below it. */
  private renderBody(comment: PdfComment, page: HTMLElement | null): DocumentFragment {
    const fragment = document.createDocumentFragment();
    const head = document.createElement("div");
    head.className = "pr-comment-head";
    const author = document.createElement("span");
    author.className = "pr-comment-author";
    author.textContent = comment.author || comment.kind;
    head.append(author);
    if (comment.date) {
      const date = document.createElement("span");
      date.className = "pr-comment-date";
      date.textContent = this.dateFormat.format(comment.date);
      head.append(date);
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
    if (comment.text) {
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

  private elementOf(comment: PdfComment): HTMLElement | undefined {
    return this.elements[this.comments.indexOf(comment)];
  }

  private select(comment: PdfComment): void {
    this.selectedId = comment.id;
    this.updateSelection();
  }

  private updateSelection(): void {
    this.comments.forEach((comment, i) => this.elements[i].setAttribute("aria-selected", String(comment.id === this.selectedId)));
  }

  /** Roving tabindex: only the focused comment is in the tab order. */
  private setFocused(id: string, moveFocus: boolean): void {
    this.focusedId = id;
    this.comments.forEach((comment, i) => {
      const element = this.elements[i];
      element.tabIndex = comment.id === id ? 0 : -1;
      if (comment.id === id && moveFocus) {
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
    const comment = this.commentFromEvent(event);
    // A click that ends a text selection, for example to copy the text of a comment, does not jump.
    if (comment && document.getSelection()?.isCollapsed !== false) {
      this.setFocused(comment.id, true);
      this.activate(comment);
    }
  }

  private onKeyDown(event: KeyboardEvent): void {
    const index = this.comments.findIndex((c) => c.id === this.focusedId);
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
      this.setFocused(this.comments[next].id, true);
    }
  }
}
