// Comment edits and their application to a PDF file as an incremental
// update. An edit is plain data, so that it can be sent between the webview
// and the extension, kept for Undo, and stored in a backup.

import { PdfFile, isName } from "./file";
import { PdfDict, PdfName, PdfRef, PdfStream, PdfString, PdfSyntaxError, decodeTextString, latin1Bytes, formatNumber, textString, type PdfValue } from "./objects";
import { incrementalUpdate } from "./update";

/**
 * An annotation of the file, or one that an earlier edit makes. An annotation
 * of the file has its pdf.js ID, for example "15R", and its key (see
 * annotationKeys). With the key, the edit finds its annotation again in a new
 * build of the file, where the annotation can have another ID.
 */
export type CommentTarget = { id: string; key?: string } | { uid: string };

export type MarkupSubtype = "Highlight" | "Underline" | "StrikeOut";

/**
 * `uid` is unique, for example a random UUID: it is also the name (/NM) of the
 * new annotation. `date` is a PDF date (7.9.4), for example
 * "D:20261215143000+01'00'".
 */
export type CommentEdit =
  | { kind: "note"; uid: string; pageIndex: number; x: number; y: number; text: string; author: string; date: string }
  | { kind: "reply"; uid: string; target: CommentTarget; text: string; author: string; date: string }
  | {
      kind: "markup";
      uid: string;
      subtype: MarkupSubtype;
      pageIndex: number;
      /** Groups of 8 numbers, in the order of the specification: top left, top right, bottom left, bottom right. */
      quadPoints: number[];
      text: string;
      author: string;
      date: string;
    }
  | { kind: "edit"; uid: string; target: CommentTarget; text: string; date: string }
  | { kind: "delete"; uid: string; target: CommentTarget };

/**
 * Whether `value` is an edit with the fields of its kind, for example from a
 * backup that an older or damaged version wrote.
 */
export function isCommentEdit(value: unknown): value is CommentEdit {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const e = value as Partial<Record<string, unknown>>;
  const string = (v: unknown) => typeof v === "string";
  const number = (v: unknown) => typeof v === "number" && Number.isFinite(v);
  const page = Number.isInteger(e.pageIndex) && (e.pageIndex as number) >= 0;
  const target = (() => {
    const t = e.target as Partial<Record<string, unknown>> | null | undefined;
    if (typeof t !== "object" || t === null) {
      return false;
    }
    return string(t.uid) || (string(t.id) && (t.key === undefined || string(t.key)));
  })();
  const made = string(e.text) && string(e.author) && string(e.date);
  if (!string(e.uid) || e.uid === "") {
    return false;
  }
  switch (e.kind) {
    case "note":
      return made && page && number(e.x) && number(e.y);
    case "reply":
      return made && target;
    case "markup":
      return (
        made &&
        page &&
        typeof e.subtype === "string" &&
        Object.hasOwn(COLORS, e.subtype) &&
        e.subtype !== "note" &&
        Array.isArray(e.quadPoints) &&
        e.quadPoints.every(number)
      );
    case "edit":
      return target && string(e.text) && string(e.date);
    case "delete":
      return target;
    default:
      return false;
  }
}

export interface AppliedEdits {
  bytes: Uint8Array;
  /** The pdf.js IDs of the annotations that the edits made, by the uid of their edit. */
  ids: Record<string, string>;
  /** The edits whose target is not in the file, for example after a new build of the PDF. */
  skipped: string[];
}

export class CommentWriteError extends Error {
  constructor(
    readonly reason: "encrypted" | "unreadable",
    message: string,
  ) {
    super(message);
  }
}

/** Size of the icon of a note, in PDF units. */
const NOTE_SIZE = 20;
const COLORS: Record<"note" | MarkupSubtype, number[]> = {
  note: [1, 0.82, 0],
  Highlight: [1, 0.9, 0],
  Underline: [0.1, 0.6, 0.1],
  StrikeOut: [0.85, 0.1, 0.1],
};
// Annotation flags (12.5.3): Print, NoZoom, NoRotate.
const FLAG_PRINT = 4;
const FLAGS_NOTE = 4 | 8 | 16;

/**
 * The file with the edits as an incremental update. The result depends only
 * on the arguments. Throws CommentWriteError.
 */
export function applyCommentEdits(bytes: Uint8Array, edits: readonly CommentEdit[]): AppliedEdits {
  return withFile(bytes, (file) => (edits.length === 0 ? { bytes, ids: {}, skipped: [] } : new Writer(file).apply(edits)));
}

/** The key (see annotationKeys) of an annotation after an edit has given it the text `text`. */
export function keyWithText(key: string, text: string): string {
  const parts = JSON.parse(key) as string[];
  // As the writer stores the text, and the reader reads it.
  parts[3] = text ? decodeTextString(textString(text).bytes) : "";
  return JSON.stringify(parts);
}

/**
 * The key of each annotation of the file, by its pdf.js ID: its subtype,
 * name, author and text. Throws CommentWriteError.
 */
export function annotationKeys(bytes: Uint8Array): Map<string, string> {
  return withFile(bytes, (file) => {
    const keys = new Map<string, string>();
    for (const [num, key] of new Writer(file).keys()) {
      keys.set(new PdfRef(num, file.generation(num)).toId(), key);
    }
    return keys;
  });
}

function withFile<T>(bytes: Uint8Array, use: (file: PdfFile) => T): T {
  try {
    const file = new PdfFile(bytes);
    if (file.trailer.has("Encrypt")) {
      throw new CommentWriteError("encrypted", "PDF Live cannot write comments into an encrypted PDF.");
    }
    return use(file);
  } catch (error) {
    if (error instanceof PdfSyntaxError) {
      throw new CommentWriteError("unreadable", `The structure of the PDF cannot be read: ${error.message}`);
    }
    throw error;
  }
}

class Writer {
  private readonly pages: { ref: PdfRef; dict: PdfDict }[];
  /** The objects of the update, by object number. */
  private readonly changed = new Map<number, PdfValue>();
  private next: number;
  private readonly refsByUid = new Map<string, PdfRef>();
  /** The page of each annotation, by object number. */
  private readonly pageOf = new Map<number, number>();
  /** The replies of each annotation (/IRT), by object number. */
  private readonly repliesOf = new Map<number, number[]>();
  private fileKeys: Map<number, string> | undefined;
  /** The annotations of the file by name (/NM). */
  private names: Map<string, number[]> | undefined;

  constructor(private readonly file: PdfFile) {
    this.pages = file.pages();
    this.next = file.size;
    this.pages.forEach((_, pageIndex) => {
      for (const ref of this.annots(pageIndex)) {
        if (!(ref instanceof PdfRef)) {
          continue;
        }
        this.pageOf.set(ref.num, pageIndex);
        const dict = this.get(ref);
        const parent = dict instanceof PdfDict ? dict.get("IRT") : undefined;
        if (parent instanceof PdfRef) {
          this.addReply(parent.num, ref.num);
        }
      }
    });
  }

  /** The key of each annotation of the file, by object number. */
  keys(): Map<number, string> {
    const keys = new Map<number, string>();
    for (const num of this.pageOf.keys()) {
      const dict = num < this.file.size ? this.file.getObject(num) : null;
      if (dict instanceof PdfDict) {
        const text = (name: string) => {
          const value = this.file.resolve(dict.get(name));
          return value instanceof PdfString ? decodeTextString(value.bytes) : "";
        };
        const subtype = dict.get("Subtype");
        keys.set(num, JSON.stringify([subtype instanceof PdfName ? subtype.name : "", text("NM"), text("T"), text("Contents")]));
      }
    }
    return keys;
  }

  apply(edits: readonly CommentEdit[]): AppliedEdits {
    const skipped: string[] = [];
    for (const edit of edits) {
      if (!this.applyOne(edit)) {
        skipped.push(edit.uid);
      }
    }
    const numbers = this.compactNumbers();
    const ids: Record<string, string> = {};
    for (const [uid, ref] of this.refsByUid) {
      if (this.pageOf.has(ref.num)) {
        ids[uid] = new PdfRef(numbers.get(ref.num) ?? ref.num, ref.gen).toId();
      }
    }
    // No update if no edit changes the file, for example if all are skipped.
    const bytes = this.changed.size > 0 ? incrementalUpdate(this.file, this.changed) : this.file.bytes;
    return { bytes, ids, skipped };
  }

  /**
   * Gives the new objects the numbers after the last one of the file, without
   * gaps: an object that a later edit deleted leaves its number unused, and
   * every number below /Size needs an entry (7.5.5). Returns the new number
   * of each moved object.
   */
  private compactNumbers(): Map<number, number> {
    const added = [...this.changed.keys()].filter((num) => num >= this.file.size).sort((a, b) => a - b);
    const numbers = new Map<number, number>();
    added.forEach((num, i) => {
      if (num !== this.file.size + i) {
        numbers.set(num, this.file.size + i);
      }
    });
    if (numbers.size === 0) {
      return numbers;
    }
    const renumber = (value: PdfValue): PdfValue => {
      if (value instanceof PdfRef) {
        const num = numbers.get(value.num);
        return num === undefined ? value : new PdfRef(num, value.gen);
      }
      if (Array.isArray(value)) {
        return value.map(renumber);
      }
      if (value instanceof PdfDict) {
        return new PdfDict([...value.entries].map(([key, item]) => [key, renumber(item)]));
      }
      if (value instanceof PdfStream) {
        return new PdfStream(renumber(value.dict) as PdfDict, value.data);
      }
      return value;
    };
    const changed = [...this.changed].map(([num, value]) => [numbers.get(num) ?? num, renumber(value)] as const);
    this.changed.clear();
    for (const [num, value] of changed) {
      this.changed.set(num, value);
    }
    return numbers;
  }

  /** Returns false if the edit cannot be applied, because its target or page is not in the file. */
  private applyOne(edit: CommentEdit): boolean {
    switch (edit.kind) {
      case "note": {
        const page = this.pages[edit.pageIndex];
        if (!page) {
          return false;
        }
        const dict = this.markupDict("Text", edit.pageIndex, edit);
        dict.set("Rect", [edit.x, edit.y - NOTE_SIZE, edit.x + NOTE_SIZE, edit.y]);
        dict.set("Name", new PdfName("Comment"));
        dict.set("F", FLAGS_NOTE);
        dict.set("C", COLORS.note);
        this.addAnnotation(edit.uid, edit.pageIndex, dict);
        return true;
      }
      case "reply": {
        const target = this.resolveTarget(edit.target);
        const parent = target && this.get(target);
        if (!target || !(parent instanceof PdfDict)) {
          return false;
        }
        const pageIndex = this.pageOf.get(target.num)!;
        const dict = this.markupDict("Text", pageIndex, edit);
        // As Acrobat: the reply is where its comment is.
        const rect = this.file.resolve(parent.get("Rect"));
        dict.set("Rect", Array.isArray(rect) ? [...rect] : [0, 0, NOTE_SIZE, NOTE_SIZE]);
        dict.set("Name", new PdfName("Comment"));
        dict.set("F", FLAGS_NOTE);
        dict.set("IRT", target);
        const ref = this.addAnnotation(edit.uid, pageIndex, dict);
        this.addReply(target.num, ref.num);
        return true;
      }
      case "markup": {
        if (!this.pages[edit.pageIndex] || edit.quadPoints.length < 8 || edit.quadPoints.length % 8) {
          return false;
        }
        const dict = this.markupDict(edit.subtype, edit.pageIndex, edit);
        const rect = boundingBox(edit.quadPoints);
        dict.set("Rect", rect);
        dict.set("QuadPoints", [...edit.quadPoints]);
        dict.set("F", FLAG_PRINT);
        dict.set("C", COLORS[edit.subtype]);
        const appearance = new PdfRef(this.next++, 0);
        this.changed.set(appearance.num, markupAppearance(edit.subtype, edit.quadPoints, rect, COLORS[edit.subtype]));
        dict.set("AP", new PdfDict([["N", appearance]]));
        this.addAnnotation(edit.uid, edit.pageIndex, dict);
        return true;
      }
      case "edit": {
        const target = this.resolveTarget(edit.target);
        if (!target) {
          return false;
        }
        const dict = this.getForWrite(target);
        if (!dict) {
          return false;
        }
        setText(dict, edit.text);
        dict.set("M", new PdfString(latin1Bytes(edit.date)));
        // Rich text (/RC) would show in place of /Contents in some viewers.
        dict.delete("RC");
        if (isName(dict.get("Subtype"), "FreeText")) {
          // The appearance of a text box shows the old text. Without one,
          // viewers draw the box from /Contents and /DA.
          dict.delete("AP");
        }
        return true;
      }
      case "delete": {
        const target = this.resolveTarget(edit.target);
        if (!target) {
          return false;
        }
        this.deleteWithReplies(target.num);
        return true;
      }
    }
  }

  /** The entries of a new markup annotation (12.5.6.2). */
  private markupDict(subtype: string, pageIndex: number, edit: { uid: string; text: string; author: string; date: string }): PdfDict {
    const date = new PdfString(latin1Bytes(edit.date));
    const dict = new PdfDict([
      ["Type", new PdfName("Annot")],
      ["Subtype", new PdfName(subtype)],
      ["P", this.pages[pageIndex].ref],
      ["NM", textString(edit.uid)],
      ["T", textString(edit.author)],
      ["M", date],
      ["CreationDate", date],
    ]);
    setText(dict, edit.text);
    return dict;
  }

  private addAnnotation(uid: string, pageIndex: number, dict: PdfDict): PdfRef {
    const ref = new PdfRef(this.next++, 0);
    this.changed.set(ref.num, dict);
    this.refsByUid.set(uid, ref);
    this.setAnnots(pageIndex, [...this.annots(pageIndex), ref]);
    this.pageOf.set(ref.num, pageIndex);
    return ref;
  }

  /**
   * Removes an annotation, its popup and its replies from their pages. Replies
   * can form a loop (/IRT): each annotation is removed once.
   */
  private deleteWithReplies(first: number): void {
    const pending = [first];
    while (pending.length > 0) {
      const num = pending.pop()!;
      const pageIndex = this.pageOf.get(num);
      if (pageIndex === undefined) {
        continue;
      }
      this.pageOf.delete(num);
      for (const reply of this.repliesOf.get(num) ?? []) {
        pending.push(reply);
      }
      const dict = this.get(new PdfRef(num, 0));
      const popup = dict instanceof PdfDict ? dict.get("Popup") : undefined;
      const removed = new Set([num, popup instanceof PdfRef ? popup.num : -1]);
      this.setAnnots(
        pageIndex,
        this.annots(pageIndex).filter((ref) => !(ref instanceof PdfRef && removed.has(ref.num))),
      );
      // An annotation of an earlier edit is not written at all.
      if (num >= this.file.size) {
        const appearance = dict instanceof PdfDict ? dict.get("AP") : undefined;
        const normal = appearance instanceof PdfDict ? appearance.get("N") : undefined;
        if (normal instanceof PdfRef) {
          this.changed.delete(normal.num);
        }
        this.changed.delete(num);
      }
    }
  }

  private resolveTarget(target: CommentTarget): PdfRef | null {
    if ("uid" in target) {
      const ref = this.refsByUid.get(target.uid);
      if (ref) {
        return this.pageOf.has(ref.num) ? ref : null;
      }
      // The annotation of an edit that is saved in the file: its name (/NM) is the uid.
      return this.byName(target.uid);
    }
    const ref = PdfRef.fromId(target.id);
    if (target.key === undefined) {
      return ref && this.pageOf.has(ref.num) ? ref : null;
    }
    // The keys of the file, without the changes of earlier edits.
    this.fileKeys ??= this.keys();
    if (ref && this.pageOf.has(ref.num) && this.fileKeys.get(ref.num) === target.key) {
      return ref;
    }
    // The annotation has another ID, for example in a new build of the file.
    const matches = [...this.fileKeys].filter(([num, key]) => key === target.key && this.pageOf.has(num));
    return matches.length === 1 ? new PdfRef(matches[0][0], this.file.generation(matches[0][0])) : null;
  }

  /** The annotation of the file with this name (/NM), if exactly one has it. */
  private byName(name: string): PdfRef | null {
    if (!this.names) {
      this.fileKeys ??= this.keys();
      this.names = new Map();
      for (const [num, key] of this.fileKeys) {
        const nm = (JSON.parse(key) as string[])[1];
        if (nm) {
          this.names.set(nm, [...(this.names.get(nm) ?? []), num]);
        }
      }
    }
    const nums = (this.names.get(name) ?? []).filter((num) => this.pageOf.has(num));
    return nums.length === 1 ? new PdfRef(nums[0], this.file.generation(nums[0])) : null;
  }

  private addReply(parent: number, reply: number): void {
    const replies = this.repliesOf.get(parent) ?? [];
    replies.push(reply);
    this.repliesOf.set(parent, replies);
  }

  private get(ref: PdfRef): PdfValue {
    return this.changed.has(ref.num) ? this.changed.get(ref.num)! : this.file.getObject(ref);
  }

  /** The dictionary `ref`, as an object of the update that can be changed. */
  private getForWrite(ref: PdfRef): PdfDict | null {
    const value = this.get(ref);
    if (!(value instanceof PdfDict)) {
      return null;
    }
    if (this.changed.get(ref.num) === value) {
      return value;
    }
    const copy = value.clone();
    this.changed.set(ref.num, copy);
    return copy;
  }

  /** The /Annots array of a page: the array object if it is indirect, else the entry of the page. */
  private annots(pageIndex: number): PdfValue[] {
    const page = this.get(this.pages[pageIndex].ref);
    const annots = page instanceof PdfDict ? page.get("Annots") : undefined;
    const array = annots instanceof PdfRef ? this.get(annots) : annots;
    return Array.isArray(array) ? array : [];
  }

  private setAnnots(pageIndex: number, annots: PdfValue[]): void {
    const pageRef = this.pages[pageIndex].ref;
    const page = this.get(pageRef);
    const current = page instanceof PdfDict ? page.get("Annots") : undefined;
    if (current instanceof PdfRef && Array.isArray(this.get(current))) {
      this.changed.set(current.num, annots);
    } else {
      this.getForWrite(pageRef)?.set("Annots", annots);
    }
  }
}

function setText(dict: PdfDict, text: string): void {
  if (text) {
    dict.set("Contents", textString(text));
  } else {
    dict.delete("Contents");
  }
}

function boundingBox(quadPoints: number[]): number[] {
  const xs = quadPoints.filter((_, i) => i % 2 === 0);
  const ys = quadPoints.filter((_, i) => i % 2 === 1);
  return [Math.min(...xs) - 1, Math.min(...ys) - 1, Math.max(...xs) + 1, Math.max(...ys) + 1];
}

/**
 * The normal appearance of a markup annotation (12.5.6.10): a form XObject.
 * A highlight fills each quadrilateral with blend mode Multiply, so that the
 * text stays readable. An underline or a strikeout is a line at the bottom or
 * in the middle of each quadrilateral.
 */
function markupAppearance(subtype: MarkupSubtype, quadPoints: number[], bbox: number[], color: number[]): PdfStream {
  const f = formatNumber;
  const rgb = color.map(f).join(" ");
  const ops: string[] = [];
  if (subtype === "Highlight") {
    ops.push("/GS0 gs", `${rgb} rg`);
    for (let i = 0; i < quadPoints.length; i += 8) {
      const [x1, y1, x2, y2, x3, y3, x4, y4] = quadPoints.slice(i, i + 8);
      ops.push(`${f(x1)} ${f(y1)} m ${f(x2)} ${f(y2)} l ${f(x4)} ${f(y4)} l ${f(x3)} ${f(y3)} l h f`);
    }
  } else {
    ops.push(`${rgb} RG`);
    for (let i = 0; i < quadPoints.length; i += 8) {
      const [x1, y1, x2, y2, x3, y3, x4, y4] = quadPoints.slice(i, i + 8);
      const height = Math.hypot(x1 - x3, y1 - y3);
      const width = Math.max(0.5, height / 14);
      // The point at the fraction t from the bottom edge to the top edge.
      const t = subtype === "Underline" ? width / 2 / (height || 1) : 0.5;
      const ax = x3 + (x1 - x3) * t;
      const ay = y3 + (y1 - y3) * t;
      const bx = x4 + (x2 - x4) * t;
      const by = y4 + (y2 - y4) * t;
      ops.push(`${f(width)} w ${f(ax)} ${f(ay)} m ${f(bx)} ${f(by)} l S`);
    }
  }
  const resources = new PdfDict();
  if (subtype === "Highlight") {
    resources.set("ExtGState", new PdfDict([["GS0", new PdfDict([["BM", new PdfName("Multiply")]])]]));
  }
  const dict = new PdfDict([
    ["Type", new PdfName("XObject")],
    ["Subtype", new PdfName("Form")],
    ["BBox", bbox],
    ["Resources", resources],
  ]);
  return new PdfStream(dict, latin1Bytes(ops.join("\n")));
}

