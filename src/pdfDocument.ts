import { createHash } from "node:crypto";
import * as vscode from "vscode";
import { annotationKeys, applyCommentEdits, isCommentEdit, keyWithText, type AppliedEdits, type CommentEdit } from "./pdf/comments";

/** The document as the editors show it: the file with the comment edits that are not saved. */
export interface DocumentContent {
  bytes: Uint8Array;
  /** SHA-1 of `bytes`. */
  hash: string;
  /**
   * Increases when the file under the edits changes, for example after a new
   * build. A pdf.js ID of an annotation of the file is valid for one base.
   */
  base: number;
  /** The uid of the edit of each new annotation, by the pdf.js ID of the annotation. */
  uids: Record<string, string>;
  /** Why the editors cannot write comments into this file, for example encryption. */
  readOnly?: string;
}

/**
 * The format of a backup, version 3: all edits since the file became the
 * base, and with `saved` the state of the last save. An edit can name a
 * saved comment by its uid, Undo can remove a saved comment, and Revert can
 * bring it back. Version 1 had only the edits that are not saved; version 2
 * had the uids of the saved edits in place of their list.
 */
interface Backup {
  version: 3;
  edits: CommentEdit[];
  saved?: SavedState;
}

interface SavedState {
  /** The edit list of the last save. */
  edits: CommentEdit[];
  /** The hash of the file that the save wrote. */
  written: string;
  /** The file on disk starts with the base: its length and hash. */
  base: { length: number; hash: string };
}

/** The state of a document from a backup. */
export interface RestoredState {
  edits: CommentEdit[];
  saved?: SavedState;
  /** The number of edits of the backup that are not valid. They are left out. */
  invalid: number;
}

/**
 * One PDF file on disk and the comment edits of its editors.
 *
 * The class watches the file and fires `onDidChange` when the file exists
 * again after it stopped changing for `pdfLive.reloadDelay` milliseconds, or
 * `onDidDelete` when it is gone. Several editor panels can show the same
 * document. Each panel subscribes to these events, reads the file and gets
 * the content to show from contentFor().
 *
 * The edits apply to the file as it was read (the base). A save writes the
 * base with all edits as one incremental update, so that Undo after a save
 * removes the comment from the file with the next save. When the file
 * changes on disk, it is the new base, and the edits that are not saved apply
 * to it.
 */
export class PdfDocument implements vscode.CustomDocument {
  private readonly onDidChangeEmitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.onDidChangeEmitter.event;

  private readonly onDidDeleteEmitter = new vscode.EventEmitter<void>();
  readonly onDidDelete = this.onDidDeleteEmitter.event;

  private readonly onDidChangeContentEmitter = new vscode.EventEmitter<void>();
  /** Fires when an edit, Undo, Redo or Revert changes the content. */
  readonly onDidChangeContent = this.onDidChangeContentEmitter.event;

  private readonly watcher: vscode.FileSystemWatcher;
  private timer: ReturnType<typeof setTimeout> | undefined;

  private file: { bytes: Uint8Array; hash: string } | undefined;
  private baseVersion = 0;
  /** The annotation keys of the file (see annotationKeys), by pdf.js ID. */
  private keys = new Map<string, string>();
  /** Why the base cannot take comments, for example encryption or a part of a build. */
  private readOnly: string | undefined;
  /** All edits since the file became the base, in order. */
  private edits: CommentEdit[];
  /** Every edit of the document, also those that Undo has removed: Redo can bring them back. */
  private readonly known = new Set<CommentEdit>();
  /** Increases with each change of `edits`. */
  private editsVersion = 0;
  /** The edit list of the last save since the file became the base. */
  private savedEdits: CommentEdit[] | undefined;
  /** The hash of the bytes of the last save. */
  private written: string | undefined;
  /** Why the edits cannot be applied to the base: then the content is the file as saved. */
  private applyError: string | undefined;
  /**
   * Counts the starts and ends of the writes of save(). A read that overlaps
   * a write can get the file from before the write, or a part of it.
   */
  private writes = 0;
  /** The saves that run one after the other. */
  private saveQueue: Promise<void> = Promise.resolve();
  /** Saves that run, or whose answer VS Code may not have yet: new edits wait. */
  private holds = 0;
  private waiting: (() => void)[] = [];
  /** From a backup: the base is the start of the file on disk, if the file is as it was saved. */
  private restoredBase: SavedState["base"] | undefined;
  private content: DocumentContent | undefined;

  constructor(
    readonly uri: vscode.Uri,
    restored?: RestoredState,
  ) {
    this.edits = restored?.edits ?? [];
    this.know(this.edits);
    if (restored?.saved) {
      this.savedEdits = restored.saved.edits;
      this.know(this.savedEdits);
      this.written = restored.saved.written;
      this.restoredBase = restored.saved.base;
    }
    if (restored && restored.invalid > 0) {
      void vscode.window.showWarningMessage(
        `PDF Live left out ${changes(restored.invalid)} of the comments of ${this.fileName()} from the backup: ` +
          `${restored.invalid === 1 ? "it is" : "they are"} not valid.`,
      );
    }
    // Watch the parent folder (not recursive) and compare the URI of each
    // event. A glob made from the file name does not match names that contain
    // glob characters such as [ ] { } * ?.
    const folder = vscode.Uri.joinPath(uri, "..");
    this.watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, "*"));
    const onEvent = (changed: vscode.Uri) => {
      if (this.isThisFile(changed)) {
        this.schedule();
      }
    };
    this.watcher.onDidChange(onEvent);
    this.watcher.onDidCreate(onEvent);
    // Tools that write a temporary file and rename it over the PDF cause a
    // delete event followed by a create event. The delay merges both.
    this.watcher.onDidDelete(onEvent);
  }

  /** The state in a backup that backup() wrote, also of an older version. */
  static async readBackup(backup: vscode.Uri): Promise<RestoredState> {
    const data = (JSON.parse(new TextDecoder().decode(await vscode.workspace.fs.readFile(backup))) ?? {}) as Partial<Record<string, unknown>>;
    const version = data.version;
    if ((version !== 1 && version !== 2 && version !== 3) || !Array.isArray(data.edits)) {
      return { edits: [], invalid: 0 };
    }
    const edits = data.edits.filter(isCommentEdit);
    const invalid = data.edits.length - edits.length;
    const saved = (typeof data.saved === "object" && data.saved !== null ? data.saved : {}) as Partial<Record<string, unknown>>;
    const base = (typeof saved.base === "object" && saved.base !== null ? saved.base : {}) as Partial<Record<string, unknown>>;
    const listed = Array.isArray(saved.edits) ? saved.edits : [];
    const savedUids = new Set<unknown>(
      version === 2 && Array.isArray(saved.uids) ? saved.uids : listed.map((edit) => (edit as { uid?: unknown } | null)?.uid),
    );
    const state = typeof saved.written === "string" && Number.isInteger(base.length) && typeof base.hash === "string";
    let savedEdits: CommentEdit[] | undefined;
    if (state && version === 3 && listed.every(isCommentEdit)) {
      savedEdits = listed;
    } else if (state && version === 2 && Array.isArray(saved.uids)) {
      // A saved edit that Undo has removed is not in a backup of version 2.
      savedEdits = edits.filter((edit) => savedUids.has(edit.uid));
    }
    if (savedEdits) {
      return { edits, saved: { edits: savedEdits, written: saved.written as string, base: base as SavedState["base"] }, invalid };
    }
    // Without the saved state, the saved edits are left out: they are in the file.
    return { edits: edits.filter((edit) => !savedUids.has(edit.uid)), invalid };
  }

  private isThisFile(changed: vscode.Uri): boolean {
    return changed.toString() === this.uri.toString() || changed.fsPath === this.uri.fsPath;
  }

  /** Reports a possible change that was not seen by the watcher. */
  checkForChange(): void {
    this.schedule();
  }

  private schedule(): void {
    clearTimeout(this.timer);
    const delay = vscode.workspace.getConfiguration("pdfLive").get<number>("reloadDelay", 300);
    this.timer = setTimeout(() => void this.fire(), Math.max(0, delay));
  }

  private async fire(): Promise<void> {
    this.timer = undefined;
    try {
      await vscode.workspace.fs.stat(this.uri);
    } catch {
      this.onDidDeleteEmitter.fire();
      return;
    }
    this.onDidChangeEmitter.fire();
  }

  /** Call before a read of the file, and give the result to contentFor() with the bytes. */
  readStarted(): number {
    return this.writes;
  }

  /**
   * The content to show for the bytes of the file. Bytes that differ from
   * the file as it was read or saved are a change on disk: they are the new
   * base. `readStart`: from readStarted() before the read. The bytes of a
   * read that overlaps a write of save() do not count.
   */
  contentFor(data: Uint8Array, readStart: number): DocumentContent {
    if (this.file && (readStart !== this.writes || this.saving)) {
      return this.current()!;
    }
    const hash = sha1(data);
    if (!this.file) {
      this.setFirstBase(data, hash);
    } else if (hash !== (this.written ?? this.file.hash)) {
      this.setBase(data, hash);
    }
    return this.current()!;
  }

  private get saving(): boolean {
    return this.writes % 2 === 1;
  }

  /** The content to show, or undefined before the file was read. */
  current(): DocumentContent | undefined {
    if (!this.file) {
      return undefined;
    }
    if (!this.content) {
      const file = this.file;
      let applied: AppliedEdits = { bytes: file.bytes, ids: {}, skipped: [] };
      let error: string | undefined;
      // A file that cannot take comments keeps the edits for the next file:
      // it can be a part of a build that is not complete.
      if (this.edits.length > 0 && this.readOnly === undefined) {
        try {
          applied = applyCommentEdits(file.bytes, this.edits);
        } catch (e) {
          // Edits of a backup, or of the file before a change on disk. All
          // edits stay; the editors show the file as it was saved.
          error = errorMessage(e);
          try {
            applied = applyCommentEdits(file.bytes, this.savedEdits ?? []);
          } catch {
            applied = { bytes: file.bytes, ids: {}, skipped: [] };
          }
        }
      }
      if (error !== undefined && this.applyError === undefined) {
        void vscode.window.showWarningMessage(
          `PDF Live cannot apply the changes of the comments that you did not save to ${this.fileName()}: ${sentence(error)} ` +
            "It shows the file as it was saved. To save again, undo these changes or revert the file.",
        );
      }
      this.applyError = error;
      if (error === undefined) {
        this.drop(applied.skipped, "the comment is not in the file any more");
      }
      this.content = this.contentOf(applied);
    }
    return this.content;
  }

  private contentOf(applied: AppliedEdits): DocumentContent {
    const file = this.file!;
    return {
      bytes: applied.bytes,
      hash: applied.bytes === file.bytes ? file.hash : sha1(applied.bytes),
      base: this.baseVersion,
      uids: Object.fromEntries(Object.entries(applied.ids).map(([uid, id]) => [id, uid])),
      readOnly: this.readOnly ?? (this.applyError === undefined ? undefined : `The changes of the comments cannot be applied: ${this.applyError}`),
    };
  }

  /** The key of an annotation of the file, see annotationKeys(). */
  annotationKey(id: string): string | undefined {
    return this.keys.get(id);
  }

  /**
   * Resolves when a new edit can go in. During a save, VS Code would count
   * the edit as saved: it takes the edits that it knows when it gets the
   * answer to the save as saved.
   */
  whenEditable(): Promise<void> {
    return this.holds === 0 ? Promise.resolve() : new Promise((resolve) => this.waiting.push(resolve));
  }

  /**
   * Adds a new edit of an editor. Returns why the file cannot take it, or
   * undefined if it is added. An edit that the file cannot take gets no Undo
   * step and does not stop a save.
   */
  tryAddEdit(edit: CommentEdit): string | undefined {
    if (!this.file) {
      return `${this.fileName()} was not read.`;
    }
    // Also when the edits cannot be applied: then the content is the file as saved.
    const problem = this.current()!.readOnly;
    if (problem !== undefined) {
      return problem;
    }
    const edits = [...this.edits, edit];
    let applied: AppliedEdits;
    try {
      applied = applyCommentEdits(this.file.bytes, edits);
    } catch (error) {
      return errorMessage(error);
    }
    if (applied.skipped.includes(edit.uid)) {
      return "target" in edit ? "The comment is not in the file any more." : "The page is not in the file.";
    }
    this.know([edit]);
    this.setEdits(edits);
    if (applied.skipped.length === 0) {
      // No second application for current().
      this.content = this.contentOf(applied);
    }
    this.onDidChangeContentEmitter.fire();
    return undefined;
  }

  /** Puts an edit back for Redo. */
  addEdit(edit: CommentEdit): void {
    if (!this.edits.some((e) => e.uid === edit.uid)) {
      this.know([edit]);
      this.setEdits([...this.edits, edit]);
      this.onDidChangeContentEmitter.fire();
    }
  }

  /** Removes an edit for Undo. An edit that is gone after a change on disk is not there any more. */
  removeEdit(uid: string): void {
    if (this.edits.some((edit) => edit.uid === uid)) {
      this.setEdits(this.edits.filter((edit) => edit.uid !== uid));
      this.onDidChangeContentEmitter.fire();
    }
  }

  /**
   * Writes the file. One save runs at a time: VS Code cancels a save when it
   * starts the next one, for example with autosave, but the write goes on.
   */
  save(): Promise<void> {
    return this.hold(() => this.write());
  }

  /**
   * Runs a save after the saves before it. New edits wait until VS Code has
   * the answer to the save: it gets it after the promise of
   * saveCustomDocument() resolves, and counts an edit event before it as
   * saved. A timer starts after the answer is sent.
   */
  private hold(save: () => Promise<void>): Promise<void> {
    this.holds++;
    const run = this.saveQueue.then(save);
    this.saveQueue = run.then(
      () => undefined,
      () => undefined,
    );
    const release = () => setTimeout(() => this.release(), 0);
    run.then(release, release);
    return run;
  }

  private async write(): Promise<void> {
    for (;;) {
      // The file can have changed on disk since it was read.
      const start = this.readStarted();
      let data: Uint8Array | undefined;
      try {
        data = await vscode.workspace.fs.readFile(this.uri);
      } catch {
        // Deleted: the save writes it again.
      }
      const content = data ? this.contentFor(data, start) : this.current();
      if (!content) {
        throw new Error(`${this.fileName()} was not read.`);
      }
      this.checkWritable(content);
      const version = this.editsVersion;
      const edits = [...this.edits];
      if (!data || sha1(data) !== content.hash) {
        this.writes++;
        try {
          await vscode.workspace.fs.writeFile(this.uri, content.bytes);
        } finally {
          this.writes++;
        }
      }
      this.written = content.hash;
      this.savedEdits = edits;
      // Undo and Redo change the edits also during the write, and VS Code
      // counts them as saved. Then the file is written again.
      if (version === this.editsVersion) {
        return;
      }
    }
  }

  private release(): void {
    // After dispose() a save can still end.
    this.holds = Math.max(0, this.holds - 1);
    if (this.holds === 0) {
      const waiting = this.waiting;
      this.waiting = [];
      for (const resolve of waiting) {
        resolve();
      }
    }
  }

  saveAs(destination: vscode.Uri): Promise<void> {
    return this.hold(async () => {
      const content = this.current();
      if (!content) {
        throw new Error(`${this.fileName()} was not read.`);
      }
      this.checkWritable(content);
      await vscode.workspace.fs.writeFile(destination, content.bytes);
    });
  }

  /** Refuses to write a content that does not have all edits. */
  private checkWritable(content: DocumentContent): void {
    if (content.readOnly !== undefined && this.edits.length > 0) {
      throw new Error(`PDF Live cannot write the comments into ${this.fileName()}: ${sentence(content.readOnly)}`);
    }
  }

  /**
   * Goes back to the last save: its edit list, also an edit that Undo has
   * removed since. VS Code keeps the Undo steps up to the save. A change on
   * disk is the new base.
   */
  async revert(): Promise<void> {
    const start = this.readStarted();
    const data = await vscode.workspace.fs.readFile(this.uri);
    this.setEdits([...(this.savedEdits ?? [])]);
    this.contentFor(data, start);
    this.onDidChangeContentEmitter.fire();
  }

  async backup(destination: vscode.Uri): Promise<void> {
    // A restored document that has not read the file yet keeps the restored state.
    const base = this.file ? { length: this.file.bytes.length, hash: this.file.hash } : this.restoredBase;
    const backup: Backup = { version: 3, edits: this.edits };
    if (this.savedEdits && this.written !== undefined && base) {
      // The file on disk is the base with the saved edits: an incremental update.
      backup.saved = { edits: this.savedEdits, written: this.written, base };
    }
    await vscode.workspace.fs.writeFile(destination, new TextEncoder().encode(JSON.stringify(backup)));
  }

  /**
   * The first read of the file. After a restore from a backup, the file can
   * be as it was saved: then the base is its start, and all edits stay.
   */
  private setFirstBase(bytes: Uint8Array, hash: string): void {
    const base = this.restoredBase;
    this.restoredBase = undefined;
    if (base && hash === this.written && bytes.length >= base.length) {
      const start = bytes.slice(0, base.length);
      if (sha1(start) === base.hash) {
        this.setFile(start, base.hash);
        return;
      }
    }
    this.setBase(bytes, hash);
  }

  /** The file changed on disk: the edits that are not saved apply to the new file. */
  private setBase(bytes: Uint8Array, hash: string): void {
    // The saved edits are in the old file. Whatever the new file has of them
    // stays.
    const saved = new Set(this.savedEdits?.map((edit) => edit.uid));
    const unsaved = this.edits.filter((edit) => !saved.has(edit.uid));
    this.takeSavedKeys();
    this.setEdits(unsaved);
    this.savedEdits = undefined;
    this.written = undefined;
    this.applyError = undefined;
    const wasReadOnly = this.readOnly !== undefined;
    this.setFile(bytes, hash);
    if (this.readOnly !== undefined && !wasReadOnly && this.edits.length > 0) {
      void vscode.window.showWarningMessage(
        `PDF Live cannot show ${changes(this.edits.length)} of the comments that you did not save on the current ${this.fileName()}. ` +
          `${sentence(this.readOnly)} PDF Live keeps them for the next version of the file.`,
      );
    }
  }

  /**
   * An edit names a comment of the file by its ID and key. A saved edit can
   * have changed the text of the comment, so the next file has the key with
   * that text. The keys follow the texts of the saved edits: no old file is
   * needed, for example after a restore, and an ID is only a hint for the
   * writer. The targets change in place, also those of edits that Undo has
   * removed, because the Undo and Redo steps of VS Code hold the edits.
   */
  private takeSavedKeys(): void {
    // The key of a comment in the base, and the text that the saved edits gave it.
    const texts = new Map<string, string>();
    for (const edit of this.savedEdits ?? []) {
      if (edit.kind === "edit" && "id" in edit.target && edit.target.key !== undefined) {
        texts.set(edit.target.key, edit.text);
      }
    }
    if (texts.size === 0) {
      return;
    }
    for (const edit of this.known) {
      if ("target" in edit && "id" in edit.target && edit.target.key !== undefined) {
        const text = texts.get(edit.target.key);
        if (text !== undefined) {
          edit.target.key = keyWithText(edit.target.key, text);
        }
      }
    }
  }

  private know(edits: CommentEdit[]): void {
    for (const edit of edits) {
      this.known.add(edit);
    }
  }

  private setFile(bytes: Uint8Array, hash: string): void {
    this.file = { bytes, hash };
    this.baseVersion++;
    this.content = undefined;
    try {
      this.keys = annotationKeys(bytes);
      this.readOnly = undefined;
    } catch (error) {
      this.keys = new Map();
      this.readOnly = errorMessage(error);
    }
  }

  private setEdits(edits: CommentEdit[]): void {
    this.edits = edits;
    this.editsVersion++;
    this.content = undefined;
  }

  /** Removes the edits that cannot be applied, with a message. */
  private drop(uids: string[], reason: string): void {
    if (uids.length === 0) {
      return;
    }
    this.setEdits(this.edits.filter((edit) => !uids.includes(edit.uid)));
    void vscode.window.showWarningMessage(
      `PDF Live cannot apply ${changes(uids.length)} of the comments to the current ${this.fileName()}: ${sentence(reason)}`,
    );
  }

  private fileName(): string {
    return this.uri.path.slice(this.uri.path.lastIndexOf("/") + 1);
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.watcher.dispose();
    this.onDidChangeEmitter.dispose();
    this.onDidDeleteEmitter.dispose();
    this.onDidChangeContentEmitter.dispose();
    // Edits that wait for a save go on, to nowhere.
    this.holds = 1;
    this.release();
  }
}

function sha1(data: Uint8Array): string {
  return createHash("sha1").update(data).digest("hex");
}

/** "1 change", "2 changes". */
function changes(count: number): string {
  return count === 1 ? "1 change" : `${count} changes`;
}

/** `text` with a period at the end. */
export function sentence(text: string): string {
  return /[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
