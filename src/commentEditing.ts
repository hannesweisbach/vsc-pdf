import { randomUUID } from "node:crypto";
import { userInfo } from "node:os";
import * as vscode from "vscode";
import type { CommentEdit, CommentTarget, MarkupSubtype } from "./pdf/comments";
import type { PdfDocument } from "./pdfDocument";

/**
 * An edit as the webview asks for it. The extension adds the uid, the
 * author, the date and the key of the target. `authors` are the authors of
 * the comments that an edit or a delete changes (a delete also removes the
 * replies), for the question before a change of comments of other people.
 */
export type EditRequest =
  | { kind: "note"; pageIndex: number; x: number; y: number; text: string }
  | { kind: "reply"; target: CommentTarget; text: string }
  | { kind: "markup"; subtype: MarkupSubtype; pageIndex: number; quadPoints: number[]; text: string }
  | { kind: "edit"; target: CommentTarget; text: string; authors: string[] }
  | { kind: "delete"; target: CommentTarget; authors: string[] };

const GONE = "The comment is not in the PDF any more.";

/** The name of an edit for Undo and Redo. */
export const EDIT_LABELS: Record<EditRequest["kind"], string> = {
  note: "Add Comment",
  reply: "Reply to Comment",
  markup: "Mark Text",
  edit: "Change Comment",
  delete: "Delete Comment",
};

/**
 * The edit for a request of the webview, or undefined if the user cancels
 * or the request does not fit the document. `base` is the base of the
 * content that the webview showed (see DocumentContent).
 */
export async function makeEdit(document: PdfDocument, request: EditRequest, base: number): Promise<CommentEdit | undefined> {
  const content = document.current();
  if (!content || content.readOnly !== undefined || !isValid(request)) {
    return undefined;
  }
  let target: CommentTarget | undefined;
  if ("target" in request) {
    target = request.target;
    if ("id" in target) {
      if (base !== content.base) {
        void vscode.window.showWarningMessage("The PDF changed while you edited the comment. Try again.");
        return undefined;
      }
      const key = document.annotationKey(target.id);
      if (key === undefined) {
        void vscode.window.showWarningMessage(GONE);
        return undefined;
      }
      target = { id: target.id, key };
    } else if (!Object.values(content.uids).includes(target.uid)) {
      // For example, Undo has removed the comment.
      void vscode.window.showWarningMessage(GONE);
      return undefined;
    }
  }
  const uid = randomUUID();
  const date = pdfDate(new Date());
  switch (request.kind) {
    case "note":
    case "reply":
    case "markup": {
      const author = await askAuthor();
      if (author === undefined) {
        return undefined;
      }
      if (request.kind === "note") {
        const { pageIndex, x, y, text } = request;
        return { kind: "note", uid, pageIndex, x, y, text, author, date };
      }
      if (request.kind === "reply") {
        return { kind: "reply", uid, target: target!, text: request.text, author, date };
      }
      const { subtype, pageIndex, quadPoints, text } = request;
      return { kind: "markup", uid, subtype, pageIndex, quadPoints, text, author, date };
    }
    case "edit":
    case "delete": {
      if (!(await confirmOthers(request))) {
        return undefined;
      }
      return request.kind === "edit"
        ? { kind: "edit", uid, target: target!, text: request.text, date }
        : { kind: "delete", uid, target: target! };
    }
  }
}

/** A request with the fields of its kind: a number that is not finite would make the PDF unreadable. */
function isValid(request: EditRequest): boolean {
  const r = request as Partial<Record<string, unknown>>;
  const number = (v: unknown) => typeof v === "number" && Number.isFinite(v);
  const text = typeof r.text === "string";
  const target =
    typeof r.target === "object" &&
    r.target !== null &&
    (typeof (r.target as { id?: unknown }).id === "string" || typeof (r.target as { uid?: unknown }).uid === "string");
  const authors = Array.isArray(r.authors) && r.authors.every((a) => typeof a === "string");
  switch (r.kind) {
    case "note":
      return text && Number.isInteger(r.pageIndex) && number(r.x) && number(r.y);
    case "reply":
      return text && target;
    case "markup":
      return (
        text &&
        Number.isInteger(r.pageIndex) &&
        ["Highlight", "Underline", "StrikeOut"].includes(r.subtype as string) &&
        Array.isArray(r.quadPoints) &&
        r.quadPoints.every(number)
      );
    case "edit":
      return text && target && authors;
    case "delete":
      return target && authors;
    default:
      return false;
  }
}

/** The setting pdfLive.comments.author: the name in the comments of the user. */
export function commentAuthor(): string {
  return vscode.workspace.getConfiguration("pdfLive").get<string>("comments.author", "").trim();
}

/** The author of new comments. The first time, the user enters it. */
async function askAuthor(): Promise<string | undefined> {
  const author = commentAuthor();
  if (author) {
    return author;
  }
  const name = (
    await vscode.window.showInputBox({
      title: "Your Name in Comments",
      prompt: "PDF Live writes this name into your comments and marks the comments with this name as yours.",
      value: defaultAuthor(),
      ignoreFocusOut: true,
      validateInput: (value) => (value.trim() ? undefined : "Enter a name."),
    })
  )?.trim();
  if (!name) {
    return undefined;
  }
  const settings = vscode.workspace.getConfiguration("pdfLive");
  try {
    await settings.update("comments.author", name, vscode.ConfigurationTarget.Global);
  } catch (error) {
    void vscode.window.showErrorMessage(`Cannot save your name in the settings: ${error instanceof Error ? error.message : String(error)}`);
  }
  return name;
}

function defaultAuthor(): string {
  try {
    return userInfo().username;
  } catch {
    return "";
  }
}

/** Asks before an edit or a delete changes comments of other people. */
async function confirmOthers(request: Extract<EditRequest, { kind: "edit" | "delete" }>): Promise<boolean> {
  const me = commentAuthor();
  const authors = Array.isArray(request.authors) ? request.authors : [];
  if (authors.every((author) => me && author === me)) {
    return true;
  }
  const names = [...new Set(authors)].map((author) => (me && author === me ? "you" : author || "an unknown author"));
  let message: string;
  let button: string;
  if (request.kind === "edit") {
    message = `Change the comment of ${names[0]}?`;
    button = "Change";
  } else {
    const replies = authors.length - 1;
    message =
      replies === 0
        ? `Delete the comment of ${names[0]}?`
        : `Delete the comment and its ${replies === 1 ? "reply" : `${replies} replies`}?`;
    button = "Delete";
  }
  const detail = authors.length > 1 ? `Written by ${list(names)}.` : undefined;
  const answer = await vscode.window.showWarningMessage(message, { modal: true, detail }, button);
  return answer === button;
}

/** "a", "a and b", "a, b and c". */
function list(names: string[]): string {
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** A PDF date (7.9.4) in local time, for example "D:20261215143000+01'00'". */
export function pdfDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const offset = -date.getTimezoneOffset();
  const zone = offset === 0 ? "Z" : `${offset > 0 ? "+" : "-"}${pad(Math.floor(Math.abs(offset) / 60))}'${pad(Math.abs(offset) % 60)}'`;
  return `D:${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}${zone}`;
}
