// Test of the PDF writer of the extension (src/pdf): comment edits applied to
// the fixtures as an incremental update, read again with pdf.js. If qpdf is
// installed, `qpdf --check` checks each result too.
//
//   ./test/make-fixtures.sh && node --test test/pdf.test.mjs

import * as esbuild from "esbuild";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const fixtures = join(root, "test", "fixtures");

async function loadModule() {
  const result = await esbuild.build({
    stdin: {
      contents:
        'export { annotationKeys, applyCommentEdits, CommentWriteError, isCommentEdit } from "./src/pdf/comments"; export { PdfFile } from "./src/pdf/file"; export { incrementalUpdate } from "./src/pdf/update"; export * from "./src/pdf/objects";',
      resolveDir: root,
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    format: "cjs",
    write: false,
  });
  const module = { exports: {} };
  const require = (id) => globalThis.process.getBuiltinModule(id);
  new Function("require", "module", "exports", result.outputFiles[0].text)(require, module, module.exports);
  return module.exports;
}

const pdfjs = await import(pathToFileURL(join(root, "node_modules", "pdfjs-dist", "legacy", "build", "pdf.mjs")).href);

/** The annotations of a PDF as pdf.js reads them, without links. */
async function annotations(bytes) {
  // pdf.js takes over the buffer that it gets.
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes), verbosity: 0 });
  const doc = await task.promise;
  const result = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    for (const a of await page.getAnnotations({ intent: "display" })) {
      if (a.subtype !== "Link") {
        result.push({
          page: n,
          id: a.id,
          subtype: a.subtype,
          author: a.titleObj?.str ?? "",
          text: a.contentsObj?.str ?? "",
          irt: a.inReplyTo ?? null,
          overlaid: a.overlaidText ?? null,
          rect: a.rect,
          quadPoints: a.quadPoints ? [...a.quadPoints] : null,
          hasAppearance: a.hasAppearance,
        });
      }
    }
  }
  await task.destroy();
  return result;
}

const hasQpdf = spawnSync("qpdf", ["--version"]).status === 0;
const scratch = mkdtempSync(join(tmpdir(), "pdf-live-pdf-test-"));

/** `qpdf --check`: 0 without errors and warnings. */
function qpdfCheck(bytes, name) {
  if (!hasQpdf) {
    return;
  }
  const file = join(scratch, `${name}.pdf`);
  writeFileSync(file, bytes);
  const result = spawnSync("qpdf", ["--check", file], { encoding: "utf8" });
  assert.equal(result.status, 0, `qpdf --check ${name}:\n${result.stdout}${result.stderr}`);
}

const DATE = "D:20261215120000+01'00'";

/** The ids of the annotations of the fixture, by their text. */
async function fixtureIds(bytes) {
  const byText = new Map((await annotations(bytes)).map((a) => [a.text, a]));
  const id = (text) => byText.get(text).id;
  return {
    anna: id("Cite the 2019 paper here."),
    bob: id("Done."),
    anna2: id("Thanks."),
    highlight: id("Rephrase this sentence."),
    hidden: id("Hidden note"),
    carl: id("A note without a date."),
    quadPoints: byText.get("Rephrase this sentence.").quadPoints,
  };
}

test("PDF writer", async (t) => {
  const pdf = await loadModule();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  await t.test("values that are read and written again are unchanged", () => {
    const samples = [
      "<</Type /Annot /Rect [72 700.5 -3.25 .5] /T (Anna \\(A\\) \\\\ x) /Contents <FEFF00FC> /F 4 /Open false /P 3 0 R /N null>>",
      "[/A#20B /C#23D (a\\nb) <41 42 4> 1 2 R [1 [2]] <<>>]",
    ];
    for (const sample of samples) {
      const first = pdf.serialize(new pdf.PdfParser(new TextEncoder().encode(sample)).readValue());
      const second = pdf.serialize(new pdf.PdfParser(first).readValue());
      assert.deepEqual(second, first);
    }
    const dict = new pdf.PdfParser(new TextEncoder().encode(samples[0])).readValue();
    assert.equal(pdf.decodeTextString(dict.get("T").bytes), "Anna (A) \\ x");
    assert.equal(pdf.decodeTextString(dict.get("Contents").bytes), "ü");
    assert.equal(dict.get("P").toId(), "3R");
    assert.equal(pdf.formatNumber(1 / 3), "0.333333");
    assert.equal(pdf.decodeTextString(pdf.textString("Grüße\n— 你好").bytes), "Grüße\r— 你好");
  });

  for (const [name, file] of [
    ["cross-reference streams", "comments.pdf"],
    ["cross-reference table", "comments-classic.pdf"],
  ]) {
    const original = readFileSync(join(fixtures, file));

    await t.test(`${name}: reads the pages`, async () => {
      const parsed = new pdf.PdfFile(new Uint8Array(original));
      assert.equal(parsed.lastXrefIsStream, file === "comments.pdf");
      assert.equal(parsed.pages().length, 3);
      for (const { dict } of parsed.pages()) {
        assert.equal(dict.get("Type").name, "Page");
      }
    });

    let updated;
    let ids;
    const fixture = await fixtureIds(original);
    await t.test(`${name}: notes, replies, a highlight, an edit and a delete`, async () => {
      const edits = [
        { kind: "note", uid: "n1", pageIndex: 1, x: 300, y: 500, text: "A new note.", author: "Dora", date: DATE },
        { kind: "reply", uid: "r1", target: { id: fixture.carl }, text: "A reply to Carl.", author: "Dora", date: DATE },
        { kind: "reply", uid: "r2", target: { uid: "n1" }, text: "Grüße — 你好\nsecond line", author: "Émile", date: DATE },
        {
          kind: "markup",
          uid: "m1",
          subtype: "Highlight",
          pageIndex: 0,
          quadPoints: fixture.quadPoints,
          text: "Highlighted again.",
          author: "Dora",
          date: DATE,
        },
        { kind: "markup", uid: "m2", subtype: "StrikeOut", pageIndex: 0, quadPoints: fixture.quadPoints, text: "", author: "Dora", date: DATE },
        { kind: "edit", uid: "e1", target: { id: fixture.highlight }, text: "Changed text.", date: DATE },
        { kind: "delete", uid: "d1", target: { id: fixture.anna } },
      ];
      const result = pdf.applyCommentEdits(new Uint8Array(original), edits);
      assert.deepEqual(result.skipped, []);
      assert.deepEqual(Object.keys(result.ids).sort(), ["m1", "m2", "n1", "r1", "r2"]);
      ({ ids } = result);
      updated = result.bytes;
      // An incremental update: the old bytes are unchanged.
      assert.deepEqual(Buffer.from(updated.subarray(0, original.length)), original);
      qpdfCheck(updated, `${file}-1`);

      const after = await annotations(updated);
      const byId = new Map(after.map((a) => [a.id, a]));
      // The note of Anna is deleted with both replies.
      assert.deepEqual([fixture.anna, fixture.bob, fixture.anna2].filter((id) => byId.has(id)), []);
      assert.equal(byId.get(fixture.highlight).text, "Changed text.");
      assert.ok(byId.has(fixture.hidden), "the hidden note of Eve stays");

      const note = byId.get(ids.n1);
      assert.deepEqual([note.page, note.subtype, note.author, note.text], [2, "Text", "Dora", "A new note."]);
      assert.deepEqual([note.rect[0], note.rect[3]], [300, 500], "the icon has its top left corner at the point");
      assert.deepEqual([byId.get(ids.r1).irt, byId.get(ids.r1).text, byId.get(ids.r1).page], [fixture.carl, "A reply to Carl.", 2]);
      assert.deepEqual([byId.get(ids.r2).irt, byId.get(ids.r2).text, byId.get(ids.r2).author], [ids.n1, "Grüße — 你好\rsecond line", "Émile"]);

      const marked = byId.get(ids.m1);
      assert.deepEqual([marked.page, marked.subtype, marked.text, marked.hasAppearance], [1, "Highlight", "Highlighted again.", true]);
      assert.equal(marked.overlaid, "This sentence is marked.", "the quadrilaterals cover the text");
      assert.deepEqual([byId.get(ids.m2).subtype, byId.get(ids.m2).text, byId.get(ids.m2).hasAppearance], ["StrikeOut", "", true]);
    });

    await t.test(`${name}: a second update on top of the first`, async () => {
      const result = pdf.applyCommentEdits(updated, [
        { kind: "edit", uid: "e2", target: { id: ids.n1 }, text: "Edited after saving.", date: DATE },
        { kind: "delete", uid: "d2", target: { id: ids.m2 } },
      ]);
      assert.deepEqual(result.skipped, []);
      qpdfCheck(result.bytes, `${file}-2`);
      const byId = new Map((await annotations(result.bytes)).map((a) => [a.id, a]));
      assert.equal(byId.get(ids.n1).text, "Edited after saving.");
      assert.equal(byId.has(ids.m2), false);
      assert.equal(byId.get(ids.r2).irt, ids.n1, "the reply stays");
    });
  }

  const original = readFileSync(join(fixtures, "comments.pdf"));

  await t.test("edits of annotations that are not in the file are skipped", async () => {
    const result = pdf.applyCommentEdits(new Uint8Array(original), [
      { kind: "reply", uid: "a", target: { id: "999R" }, text: "x", author: "Dora", date: DATE },
      { kind: "edit", uid: "b", target: { uid: "unknown" }, text: "x", date: DATE },
      { kind: "note", uid: "c", pageIndex: 7, x: 0, y: 0, text: "x", author: "Dora", date: DATE },
      { kind: "edit", uid: "d", target: { id: "14R" }, text: "Still applied.", date: DATE },
    ]);
    assert.deepEqual(result.skipped, ["a", "b", "c"]);
    const none = pdf.applyCommentEdits(new Uint8Array(original), [{ kind: "delete", uid: "x", target: { id: "999R" } }]);
    assert.deepEqual(Buffer.from(none.bytes), original, "no update if all edits are skipped");
    const carl = (await annotations(result.bytes)).find((a) => a.id === "14R");
    assert.equal(carl.author, "Carl");
    assert.equal(carl.text, "Still applied.");
  });

  await t.test("a note that a later edit deletes is not written", async () => {
    const before = await annotations(original);
    const result = pdf.applyCommentEdits(new Uint8Array(original), [
      { kind: "note", uid: "n", pageIndex: 0, x: 100, y: 100, text: "Gone again.", author: "Dora", date: DATE },
      { kind: "reply", uid: "r", target: { uid: "n" }, text: "Gone too.", author: "Dora", date: DATE },
      { kind: "delete", uid: "d", target: { uid: "n" } },
    ]);
    assert.deepEqual(result.ids, {});
    assert.deepEqual(await annotations(result.bytes), before);
    assert.equal(Buffer.from(result.bytes).includes("Gone"), false);
    qpdfCheck(result.bytes, "deleted-note");
  });

  await t.test("the same edits give the same bytes", () => {
    const edits = [
      { kind: "note", uid: "4f1c-uid", pageIndex: 0, x: 100, y: 100, text: "Same.", author: "Dora", date: DATE },
      { kind: "markup", uid: "m", subtype: "Underline", pageIndex: 0, quadPoints: [0, 10, 10, 10, 0, 0, 10, 0], text: "", author: "Dora", date: DATE },
    ];
    const first = pdf.applyCommentEdits(new Uint8Array(original), edits).bytes;
    const second = pdf.applyCommentEdits(new Uint8Array(original), edits).bytes;
    assert.deepEqual(Buffer.from(second), Buffer.from(first));
    assert.ok(Buffer.from(first).includes("/NM (4f1c-uid)"), "the uid is the name of the annotation");
    const other = pdf.applyCommentEdits(new Uint8Array(original), [{ ...edits[0], text: "Other." }]).bytes;
    assert.notDeepEqual(Buffer.from(other.subarray(-120)), Buffer.from(first.subarray(-120)), "another update has another ID");
  });

  await t.test("a target with a key is found in a new build of the file", async () => {
    const keys = pdf.annotationKeys(new Uint8Array(original));
    const fixture = await fixtureIds(original);
    assert.equal(keys.get(fixture.anna), JSON.stringify(["Text", "", "Anna", "Cite the 2019 paper here."]));
    // comments-classic.pdf has the same annotations with other object numbers.
    const rebuilt = new Uint8Array(readFileSync(join(fixtures, "comments-classic.pdf")));
    const moved = await fixtureIds(rebuilt);
    assert.notEqual(moved.anna, fixture.anna);
    const result = pdf.applyCommentEdits(rebuilt, [
      { kind: "reply", uid: "r", target: { id: fixture.anna, key: keys.get(fixture.anna) }, text: "Found.", author: "Dora", date: DATE },
      { kind: "edit", uid: "e", target: { id: fixture.carl, key: keys.get(fixture.carl) }, text: "Found too.", date: DATE },
      { kind: "edit", uid: "x", target: { id: moved.carl, key: JSON.stringify(["Text", "", "Carl", "Changed in the new build."]) }, text: "x", date: DATE },
    ]);
    assert.deepEqual(result.skipped, ["x"], "an annotation with another key is not the target");
    const byId = new Map((await annotations(result.bytes)).map((a) => [a.id, a]));
    assert.equal(byId.get(result.ids.r).irt, moved.anna);
    assert.equal(byId.get(moved.carl).text, "Found too.");
  });

  /** The file with an update that sets `entries` in the annotation `id`, and adds `objects`. */
  const changeAnnotation = (bytes, id, entries, objects = new Map()) => {
    const file = new pdf.PdfFile(bytes);
    const ref = pdf.PdfRef.fromId(id);
    const dict = file.getObject(ref).clone();
    for (const [key, value] of Object.entries(entries)) {
      dict.set(key, value);
    }
    return pdf.incrementalUpdate(file, new Map([...objects, [ref.num, dict]]));
  };

  await t.test("a delete of a comment whose replies form a loop removes each annotation once", async () => {
    const step = pdf.applyCommentEdits(new Uint8Array(original), [
      { kind: "note", uid: "n", pageIndex: 0, x: 100, y: 100, text: "In a loop.", author: "Dora", date: DATE },
      { kind: "reply", uid: "r", target: { uid: "n" }, text: "Also in the loop.", author: "Dora", date: DATE },
    ]);
    // The note replies to its reply.
    const looped = changeAnnotation(step.bytes, step.ids.n, { IRT: pdf.PdfRef.fromId(step.ids.r) });
    const result = pdf.applyCommentEdits(looped, [{ kind: "delete", uid: "d", target: { id: step.ids.n } }]);
    assert.deepEqual(result.skipped, []);
    const ids = (await annotations(result.bytes)).map((a) => a.id);
    assert.deepEqual([step.ids.n, step.ids.r].filter((id) => ids.includes(id)), []);
    assert.deepEqual(ids, (await annotations(original)).map((a) => a.id));
    qpdfCheck(result.bytes, "reply-loop");
  });

  await t.test("a changed text box loses its appearance, which shows the old text", async () => {
    // The highlight of Bob as a text box with an appearance.
    const file = new pdf.PdfFile(new Uint8Array(original));
    const fixture = await fixtureIds(original);
    const appearance = new pdf.PdfStream(new pdf.PdfDict([["Subtype", new pdf.PdfName("Form")], ["BBox", [0, 0, 100, 20]]]), new TextEncoder().encode("BT /Helv 12 Tf (Old) Tj ET"));
    const textBox = changeAnnotation(
      new Uint8Array(original),
      fixture.highlight,
      {
        Subtype: new pdf.PdfName("FreeText"),
        DA: new pdf.PdfString(new TextEncoder().encode("/Helv 12 Tf 0 g")),
        AP: new pdf.PdfDict([["N", new pdf.PdfRef(file.size, 0)]]),
      },
      new Map([[file.size, appearance]]),
    );
    const before = (await annotations(textBox)).find((a) => a.id === fixture.highlight);
    assert.deepEqual([before.subtype, before.hasAppearance], ["FreeText", true]);
    const result = pdf.applyCommentEdits(textBox, [{ kind: "edit", uid: "e", target: { id: fixture.highlight }, text: "New", date: DATE }]);
    const dict = new pdf.PdfFile(result.bytes).getObject(pdf.PdfRef.fromId(fixture.highlight));
    assert.equal(pdf.decodeTextString(dict.get("Contents").bytes), "New");
    assert.equal(dict.has("AP"), false);
    assert.equal(dict.has("DA"), true, "viewers draw the box from /DA and /Contents");
    qpdfCheck(result.bytes, "text-box");
  });

  await t.test("new objects have numbers without gaps, also after a delete in the same update", async () => {
    const size = new pdf.PdfFile(new Uint8Array(original)).size;
    const quadPoints = (await fixtureIds(original)).quadPoints;
    const markup = (uid) => ({ kind: "markup", uid, subtype: "Highlight", pageIndex: 0, quadPoints, text: uid, author: "Dora", date: DATE });
    // Each highlight is two objects: the annotation and its appearance.
    const result = pdf.applyCommentEdits(new Uint8Array(original), [markup("a"), markup("b"), { kind: "delete", uid: "d", target: { uid: "a" } }]);
    // The appearance of b has the first new number, b the next one.
    assert.equal(result.ids.b, `${size + 1}R`);
    const updated = new pdf.PdfFile(result.bytes);
    assert.equal(updated.trailer.get("Size"), size + 3, "the highlight, its appearance and the cross-reference stream");
    const b = (await annotations(result.bytes)).find((a) => a.id === result.ids.b);
    assert.deepEqual([b.text, b.hasAppearance], ["b", true], "the reference to the appearance has its new number");
    qpdfCheck(result.bytes, "compact-numbers");
  });

  await t.test("an edit finds a comment of a saved edit by its name", async () => {
    const saved = pdf.applyCommentEdits(new Uint8Array(original), [
      { kind: "note", uid: "n", pageIndex: 0, x: 100, y: 100, text: "Saved.", author: "Dora", date: DATE },
    ]);
    // The next edits apply to the saved file, without the edit of the note.
    const result = pdf.applyCommentEdits(saved.bytes, [{ kind: "reply", uid: "r", target: { uid: "n" }, text: "Not saved.", author: "Dora", date: DATE }]);
    assert.deepEqual(result.skipped, []);
    assert.equal((await annotations(result.bytes)).find((a) => a.id === result.ids.r).irt, saved.ids.n);
  });

  await t.test("edits are checked, and a value that PDF cannot store is refused", () => {
    const valid = [
      { kind: "note", uid: "n", pageIndex: 0, x: 1, y: 2, text: "", author: "Dora", date: DATE },
      { kind: "reply", uid: "r", target: { uid: "n" }, text: "x", author: "Dora", date: DATE },
      { kind: "markup", uid: "m", subtype: "StrikeOut", pageIndex: 0, quadPoints: [0, 1, 2, 3, 4, 5, 6, 7], text: "", author: "", date: DATE },
      { kind: "edit", uid: "e", target: { id: "14R", key: "[]" }, text: "x", date: DATE },
      { kind: "delete", uid: "d", target: { id: "14R" } },
    ];
    assert.deepEqual(valid.map(pdf.isCommentEdit), [true, true, true, true, true]);
    const invalid = [
      null,
      { ...valid[0], uid: "" },
      { ...valid[0], x: "1" },
      { ...valid[0], pageIndex: -1 },
      { ...valid[1], target: {} },
      { ...valid[2], subtype: "Squiggly" },
      { ...valid[2], subtype: "note" },
      { ...valid[2], quadPoints: [0, Number.NaN] },
      { ...valid[3], text: undefined },
      { ...valid[4], kind: "rename" },
    ];
    assert.deepEqual(invalid.map(pdf.isCommentEdit), invalid.map(() => false));
    assert.throws(() => pdf.serialize(new pdf.PdfDict([["C", undefined]])), /cannot store/);
    assert.throws(() => pdf.serialize([1, {}]), /cannot store/);
  });

  await t.test("a hybrid file: the table of a section comes before its cross-reference stream", () => {
    const base = readFileSync(join(fixtures, "comments-classic.pdf"));
    const file = new pdf.PdfFile(new Uint8Array(base));
    // n: in the table and in the stream. m: only in the stream. f: free in the table, in the stream.
    const [n, m, f, s] = [file.size, file.size + 1, file.size + 2, file.size + 3];
    const root = file.trailer.get("Root");
    const parts = [Buffer.from(base)];
    let length = base.length;
    const add = (text) => {
      const offset = length;
      parts.push(Buffer.from(text, "latin1"));
      length += text.length;
      return offset;
    };
    const inTable = add(`\n${n} 0 obj\n(table)\nendobj\n`);
    const inStream = add(`${n} 0 obj\n(stream)\nendobj\n`);
    const onlyInStream = add(`${m} 0 obj\n(only in the stream)\nendobj\n`);
    const freeInTable = add(`${f} 0 obj\n(free in the table)\nendobj\n`);
    const entry = (offset) => String.fromCharCode(1, offset >>> 24, (offset >>> 16) & 255, (offset >>> 8) & 255, offset & 255, 0, 0);
    const data = entry(inStream) + entry(onlyInStream) + entry(freeInTable);
    const stream = add(`${s} 0 obj\n<< /Type /XRef /Size ${s + 1} /W [1 4 2] /Index [${n} 3] /Length ${data.length} >>\nstream\n${data}\nendstream\nendobj\n`);
    const pad = (offset) => String(offset).padStart(10, "0");
    const table = add(
      `xref\n${n} 1\n${pad(inTable)} 00000 n \n${f} 1\n0000000000 00001 f \n` +
        `trailer\n<< /Size ${s + 1} /Root ${root.num} ${root.gen} R /Prev ${file.startxref} /XRefStm ${stream} >>\n`,
    );
    add(`startxref\n${table}\n%%EOF\n`);
    const hybrid = new pdf.PdfFile(new Uint8Array(Buffer.concat(parts)));
    const text = (num) => pdf.latin1(hybrid.getObject(num).bytes);
    assert.equal(text(n), "table", "the table has the object");
    assert.equal(text(m), "only in the stream", "the table does not have it");
    assert.equal(hybrid.getObject(f), null, "free in the table, as pdf.js reads it");
    assert.equal(hybrid.pages().length, file.pages().length, "the objects of the older sections are there");
  });

  await t.test("a file with 200 000 objects takes comments", async () => {
    const file = new pdf.PdfFile(new Uint8Array(original));
    const objects = new Map();
    for (let num = file.size; num < file.size + 200_000; num++) {
      objects.set(num, null);
    }
    const large = pdf.incrementalUpdate(file, objects);
    const size = new pdf.PdfFile(large).size;
    assert.ok(size > file.size + 200_000);
    assert.equal(pdf.annotationKeys(large).size, pdf.annotationKeys(new Uint8Array(original)).size);
    const result = pdf.applyCommentEdits(large, [{ kind: "note", uid: "n", pageIndex: 0, x: 1, y: 1, text: "Large.", author: "Dora", date: DATE }]);
    assert.equal(result.ids.n, `${size}R`);
    assert.equal(new pdf.PdfFile(result.bytes).size, size + 2, "the note and the cross-reference stream");
  });

  await t.test("encrypted and damaged files are refused", () => {
    const note = { kind: "note", uid: "n", pageIndex: 0, x: 0, y: 0, text: "x", author: "Dora", date: DATE };
    assert.throws(
      () => pdf.applyCommentEdits(new Uint8Array(readFileSync(join(fixtures, "encrypted.pdf"))), [note]),
      (error) => error instanceof pdf.CommentWriteError && error.reason === "encrypted",
    );
    const damaged = new Uint8Array(original);
    damaged.set(new TextEncoder().encode("garbage!"), original.lastIndexOf("startxref") + 10);
    assert.throws(
      () => pdf.applyCommentEdits(damaged, [note]),
      (error) => error instanceof pdf.CommentWriteError && error.reason === "unreadable",
    );
  });
});
