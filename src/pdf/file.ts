// Reads the structure of a PDF file: the cross-reference sections (tables and
// streams, 7.5.4 and 7.5.8), the trailer, and the objects, also those in
// object streams (7.5.7). Only what the incremental update needs: a file whose
// structure is damaged is refused, not repaired.

import { constants, inflateSync } from "node:zlib";
import {
  findLastKeyword,
  PdfDict,
  PdfName,
  PdfParser,
  PdfRef,
  PdfStream,
  PdfSyntaxError,
  type PdfValue,
} from "./objects";

type XrefEntry = { type: 0 } | { type: 1; offset: number; gen: number } | { type: 2; stream: number; index: number };

export class PdfFile {
  /** The trailer of the last update. */
  readonly trailer: PdfDict;
  /** Offset of the last cross-reference section. */
  readonly startxref: number;
  /** The last cross-reference section is a stream, not a table. */
  readonly lastXrefIsStream: boolean;
  /** One more than the highest object number. */
  readonly size: number;
  private readonly entries = new Map<number, XrefEntry>();
  private readonly cache = new Map<number, PdfValue>();
  private readonly objectStreams = new Map<number, { data: Uint8Array; offsets: Map<number, number> }>();

  constructor(readonly bytes: Uint8Array) {
    const start = findLastKeyword(bytes, "startxref");
    if (start < 0) {
      throw new PdfSyntaxError("no startxref");
    }
    const parser = new PdfParser(bytes, start + "startxref".length);
    this.startxref = parser.readInteger();
    let trailer: PdfDict | null = null;
    let lastIsStream = false;
    const visited = new Set<number>();
    let offset: number | null = this.startxref;
    while (offset !== null) {
      if (visited.has(offset) || offset < 0 || offset >= bytes.length) {
        throw new PdfSyntaxError(`bad cross-reference offset ${offset}`);
      }
      visited.add(offset);
      const section = this.readSection(offset);
      if (!trailer) {
        trailer = section.trailer;
        lastIsStream = section.isStream;
      }
      const prev = section.trailer.get("Prev");
      offset = typeof prev === "number" ? prev : null;
    }
    this.trailer = trailer!;
    this.lastXrefIsStream = lastIsStream;
    const size = this.trailer.get("Size");
    // A loop: a spread of all object numbers into Math.max overflows the stack in a large file.
    let highest = -1;
    for (const num of this.entries.keys()) {
      highest = Math.max(highest, num);
    }
    this.size = Math.max(typeof size === "number" ? size : 0, highest + 1);
  }

  /** The object `ref`, or null if it does not exist. */
  getObject(ref: PdfRef | number): PdfValue {
    const num = typeof ref === "number" ? ref : ref.num;
    if (this.cache.has(num)) {
      return this.cache.get(num)!;
    }
    const entry = this.entries.get(num);
    let value: PdfValue = null;
    if (entry?.type === 1) {
      value = this.readObjectAt(entry.offset, num);
    } else if (entry?.type === 2) {
      value = this.readFromObjectStream(entry.stream, entry.index, num);
    }
    this.cache.set(num, value);
    return value;
  }

  /** The generation of object `num` in the cross-reference data (0 for a new object). */
  generation(num: number): number {
    const entry = this.entries.get(num);
    return entry?.type === 1 ? entry.gen : 0;
  }

  /** `value`, or the object that it refers to. */
  resolve(value: PdfValue | undefined): PdfValue {
    return value instanceof PdfRef ? this.getObject(value) : (value ?? null);
  }

  /** The decoded data of a stream (filter FlateDecode, with predictors, or none). */
  decodeStream(stream: PdfStream): Uint8Array {
    let filter = this.resolve(stream.dict.get("Filter"));
    let params = this.resolve(stream.dict.get("DecodeParms"));
    if (Array.isArray(filter)) {
      if (filter.length > 1) {
        throw new PdfSyntaxError("more than one filter");
      }
      filter = filter[0] ?? null;
      params = Array.isArray(params) ? (params[0] ?? null) : params;
    }
    if (filter === null) {
      return stream.data;
    }
    if (!(filter instanceof PdfName) || filter.name !== "FlateDecode") {
      throw new PdfSyntaxError(`unsupported filter ${filter instanceof PdfName ? filter.name : "?"}`);
    }
    const data = new Uint8Array(inflateSync(stream.data, { finishFlush: constants.Z_SYNC_FLUSH }));
    return params instanceof PdfDict ? undoPredictor(data, params) : data;
  }

  /** The page dictionaries, in the order of the pages. */
  pages(): { ref: PdfRef; dict: PdfDict }[] {
    const pages: { ref: PdfRef; dict: PdfDict }[] = [];
    const root = this.resolve(this.trailer.get("Root"));
    if (!(root instanceof PdfDict)) {
      throw new PdfSyntaxError("no document catalog");
    }
    const visited = new Set<number>();
    const walk = (ref: PdfValue | undefined) => {
      if (!(ref instanceof PdfRef) || visited.has(ref.num)) {
        return;
      }
      visited.add(ref.num);
      const node = this.getObject(ref);
      if (!(node instanceof PdfDict)) {
        return;
      }
      const kids = this.resolve(node.get("Kids"));
      if (Array.isArray(kids)) {
        kids.forEach(walk);
      } else {
        pages.push({ ref, dict: node });
      }
    };
    walk(root.get("Pages"));
    return pages;
  }

  private readSection(offset: number): { trailer: PdfDict; isStream: boolean } {
    const parser = new PdfParser(this.bytes, offset);
    if (parser.peekToken() === "xref") {
      parser.expectKeyword("xref");
      const entries = this.readTable(parser);
      const trailer = parser.readValue();
      if (!(trailer instanceof PdfDict)) {
        throw new PdfSyntaxError("trailer is not a dictionary");
      }
      // Newer sections are read first: an object keeps its first entry.
      for (const [num, entry] of entries) {
        if (!this.entries.has(num)) {
          this.entries.set(num, entry);
        }
      }
      // A hybrid file (7.5.8.4): the objects in object streams are in the
      // stream of /XRefStm. It comes after the table of its section, also
      // after a free entry, and before the sections of /Prev, as in pdf.js.
      const stream = trailer.get("XRefStm");
      if (typeof stream === "number") {
        this.readSection(stream);
      }
      return { trailer, isStream: false };
    }
    const num = parser.readInteger();
    parser.readInteger();
    parser.expectKeyword("obj");
    const stream = parser.readValue();
    if (!(stream instanceof PdfStream) || !isName(stream.dict.get("Type"), "XRef")) {
      throw new PdfSyntaxError(`no cross-reference section at ${offset}`);
    }
    this.readStreamSection(stream);
    // The stream is an object of the file too.
    if (!this.entries.has(num)) {
      this.entries.set(num, { type: 1, offset, gen: 0 });
    }
    return { trailer: stream.dict, isStream: true };
  }

  private readTable(parser: PdfParser): Map<number, XrefEntry> {
    const entries = new Map<number, XrefEntry>();
    while (parser.peekToken() !== "trailer") {
      const first = parser.readInteger();
      const count = parser.readInteger();
      for (let i = 0; i < count; i++) {
        const offset = parser.readInteger();
        const gen = parser.readInteger();
        parser.skipSpace();
        const kind = String.fromCharCode(this.bytes[parser.pos++]);
        if (kind !== "n" && kind !== "f") {
          throw new PdfSyntaxError(`bad cross-reference entry at ${parser.pos}`);
        }
        // Object 0 is the head of the free list: never an object.
        if (first + i > 0) {
          entries.set(first + i, kind === "n" ? { type: 1, offset, gen } : { type: 0 });
        }
      }
    }
    parser.expectKeyword("trailer");
    return entries;
  }

  private readStreamSection(stream: PdfStream): void {
    const widths = stream.dict.get("W");
    if (!Array.isArray(widths) || widths.length < 3 || !widths.every((w) => typeof w === "number")) {
      throw new PdfSyntaxError("bad /W of a cross-reference stream");
    }
    const [w1, w2, w3] = widths as number[];
    const size = stream.dict.get("Size");
    const index = stream.dict.get("Index") ?? [0, typeof size === "number" ? size : 0];
    if (!Array.isArray(index)) {
      throw new PdfSyntaxError("bad /Index of a cross-reference stream");
    }
    const data = this.decodeStream(stream);
    const field = (pos: number, width: number) => {
      let value = 0;
      for (let i = 0; i < width; i++) {
        value = value * 256 + data[pos + i];
      }
      return value;
    };
    let pos = 0;
    for (let i = 0; i + 1 < index.length; i += 2) {
      const first = index[i] as number;
      const count = index[i + 1] as number;
      for (let j = 0; j < count; j++, pos += w1 + w2 + w3) {
        if (pos + w1 + w2 + w3 > data.length) {
          throw new PdfSyntaxError("cross-reference stream is too short");
        }
        const num = first + j;
        const type = w1 === 0 ? 1 : field(pos, w1);
        const second = field(pos + w1, w2);
        const third = field(pos + w1 + w2, w3);
        if (num === 0 || this.entries.has(num)) {
          continue;
        }
        if (type === 1) {
          this.entries.set(num, { type: 1, offset: second, gen: third });
        } else if (type === 2) {
          this.entries.set(num, { type: 2, stream: second, index: third });
        } else {
          this.entries.set(num, { type: 0 });
        }
      }
    }
  }

  private readObjectAt(offset: number, num: number): PdfValue {
    const parser = new PdfParser(this.bytes, offset, (ref) => {
      const length = this.getObject(ref);
      return typeof length === "number" ? length : undefined;
    });
    const found = parser.readInteger();
    parser.readInteger();
    parser.expectKeyword("obj");
    if (found !== num) {
      throw new PdfSyntaxError(`object ${num} is not at offset ${offset}`);
    }
    return parser.readValue();
  }

  private readFromObjectStream(streamNum: number, index: number, num: number): PdfValue {
    let objectStream = this.objectStreams.get(streamNum);
    if (!objectStream) {
      const stream = this.getObject(streamNum);
      if (!(stream instanceof PdfStream)) {
        throw new PdfSyntaxError(`object stream ${streamNum} is missing`);
      }
      const data = this.decodeStream(stream);
      const n = stream.dict.get("N");
      const first = stream.dict.get("First");
      if (typeof n !== "number" || typeof first !== "number") {
        throw new PdfSyntaxError(`bad object stream ${streamNum}`);
      }
      const header = new PdfParser(data);
      const offsets = new Map<number, number>();
      for (let i = 0; i < n; i++) {
        const objNum = header.readInteger();
        offsets.set(objNum, first + header.readInteger());
      }
      objectStream = { data, offsets };
      this.objectStreams.set(streamNum, objectStream);
    }
    const offset = objectStream.offsets.get(num);
    if (offset === undefined) {
      throw new PdfSyntaxError(`object ${num} is not in object stream ${streamNum} (index ${index})`);
    }
    return new PdfParser(objectStream.data, offset).readValue();
  }
}

export function isName(value: PdfValue | undefined, name: string): boolean {
  return value instanceof PdfName && value.name === name;
}

/** Undoes a PNG predictor (10 to 15) of FlateDecode (7.4.4.4). TIFF predictor 2 is not supported. */
function undoPredictor(data: Uint8Array, params: PdfDict): Uint8Array {
  const predictor = params.get("Predictor");
  if (typeof predictor !== "number" || predictor <= 1) {
    return data;
  }
  if (predictor < 10) {
    throw new PdfSyntaxError(`unsupported predictor ${predictor}`);
  }
  const num = (key: string, fallback: number) => {
    const value = params.get(key);
    return typeof value === "number" ? value : fallback;
  };
  const colors = num("Colors", 1);
  const bits = num("BitsPerComponent", 8);
  const columns = num("Columns", 1);
  const bpp = Math.max(1, Math.ceil((colors * bits) / 8));
  const rowLength = Math.ceil((colors * bits * columns) / 8);
  const rows = Math.floor(data.length / (rowLength + 1));
  const out = new Uint8Array(rows * rowLength);
  let previous = new Uint8Array(rowLength);
  for (let row = 0; row < rows; row++) {
    const type = data[row * (rowLength + 1)];
    const input = data.subarray(row * (rowLength + 1) + 1, (row + 1) * (rowLength + 1));
    const current = out.subarray(row * rowLength, (row + 1) * rowLength);
    for (let i = 0; i < rowLength; i++) {
      const left = i >= bpp ? current[i - bpp] : 0;
      const up = previous[i];
      const upLeft = i >= bpp ? previous[i - bpp] : 0;
      let value = input[i];
      switch (type) {
        case 0:
          break;
        case 1:
          value += left;
          break;
        case 2:
          value += up;
          break;
        case 3:
          value += (left + up) >> 1;
          break;
        case 4: {
          const p = left + up - upLeft;
          const pa = Math.abs(p - left);
          const pb = Math.abs(p - up);
          const pc = Math.abs(p - upLeft);
          value += pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
          break;
        }
        default:
          throw new PdfSyntaxError(`bad PNG filter type ${type}`);
      }
      current[i] = value & 0xff;
    }
    previous = current;
  }
  return out;
}
