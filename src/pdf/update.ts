// Incremental update (7.5.6): the new and changed objects and a new
// cross-reference section are appended to the unchanged bytes of the file.
// The section is a stream if the last section of the file is one, else a
// table, so that a reader that could read the file can read the update.

import { createHash } from "node:crypto";
import type { PdfFile } from "./file";
import { concat, latin1Bytes, PdfDict, PdfName, PdfStream, PdfString, serialize, type PdfValue } from "./objects";

/** The file with `objects` (by object number) appended as an update. */
export function incrementalUpdate(file: PdfFile, objects: Map<number, PdfValue>): Uint8Array {
  const parts: Uint8Array[] = [file.bytes];
  let length = file.bytes.length;
  const append = (part: Uint8Array | string) => {
    const bytes = typeof part === "string" ? latin1Bytes(part) : part;
    parts.push(bytes);
    length += bytes.length;
  };
  const last = file.bytes[file.bytes.length - 1];
  if (last !== 0x0a && last !== 0x0d) {
    append("\n");
  }

  const offsets = new Map<number, { offset: number; gen: number }>();
  for (const num of [...objects.keys()].sort((a, b) => a - b)) {
    const gen = file.generation(num);
    offsets.set(num, { offset: length, gen });
    append(`${num} ${gen} obj\n`);
    append(serialize(objects.get(num)!));
    append("\nendobj\n");
  }

  // A loop: a spread of all object numbers into Math.max overflows the stack in a large file.
  let highest = file.size - 1;
  for (const num of objects.keys()) {
    highest = Math.max(highest, num);
  }
  const trailer = new PdfDict();
  for (const key of ["Root", "Info", "Encrypt"]) {
    const value = file.trailer.get(key);
    if (value !== undefined) {
      trailer.set(key, value);
    }
  }
  // The first ID stays; the second changes with each update (14.4). It is a
  // hash of the update, so that the same edits give the same bytes.
  const hash = createHash("md5");
  for (const part of parts.slice(1)) {
    hash.update(part);
  }
  const id = file.trailer.get("ID");
  const newId = new PdfString(new Uint8Array(hash.update(String(file.startxref)).digest()));
  trailer.set("ID", [Array.isArray(id) && id[0] instanceof PdfString ? id[0] : newId, newId]);
  trailer.set("Prev", file.startxref);

  const xrefOffset = length;
  if (file.lastXrefIsStream) {
    const streamNum = highest + 1;
    offsets.set(streamNum, { offset: xrefOffset, gen: 0 });
    const offsetWidth = Math.max(4, Math.ceil(Math.log2(xrefOffset + 1) / 8));
    const index: number[] = [];
    const rows: Uint8Array[] = [];
    for (const [first, count] of runs([...offsets.keys()])) {
      index.push(first, count);
      for (let num = first; num < first + count; num++) {
        const { offset, gen } = offsets.get(num)!;
        rows.push(Uint8Array.from([1, ...bigEndian(offset, offsetWidth), ...bigEndian(gen, 2)]));
      }
    }
    trailer.set("Type", new PdfName("XRef"));
    trailer.set("Size", streamNum + 1);
    trailer.set("Index", index);
    trailer.set("W", [1, offsetWidth, 2]);
    append(`${streamNum} 0 obj\n`);
    append(serialize(new PdfStream(trailer, concat(rows))));
    append("\nendobj\n");
  } else {
    trailer.set("Size", highest + 1);
    append("xref\n");
    for (const [first, count] of runs([...offsets.keys()])) {
      append(`${first} ${count}\n`);
      for (let num = first; num < first + count; num++) {
        const { offset, gen } = offsets.get(num)!;
        // Each entry has exactly 20 bytes (7.5.4).
        append(`${String(offset).padStart(10, "0")} ${String(gen).padStart(5, "0")} n\r\n`);
      }
    }
    append("trailer\n");
    append(serialize(trailer));
    append("\n");
  }
  append(`startxref\n${xrefOffset}\n%%EOF\n`);
  return concat(parts);
}

/** Runs of consecutive numbers: [first, count] pairs. */
function runs(numbers: number[]): [number, number][] {
  const sorted = [...numbers].sort((a, b) => a - b);
  const result: [number, number][] = [];
  for (const num of sorted) {
    const run = result.at(-1);
    if (run && run[0] + run[1] === num) {
      run[1]++;
    } else {
      result.push([num, 1]);
    }
  }
  return result;
}

function bigEndian(value: number, width: number): number[] {
  const out: number[] = [];
  for (let i = width - 1; i >= 0; i--) {
    out.push(Math.floor(value / 256 ** i) % 256);
  }
  return out;
}
