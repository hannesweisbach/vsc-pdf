// PDF objects (ISO 32000-1, 7.3): the values, a parser that reads them from
// the bytes of a file, and a serializer that writes them again. Strings and
// names keep their bytes, so that a dictionary that is read and written again
// is unchanged except for the entries that the caller changes.

export class PdfName {
  constructor(readonly name: string) {}
}

export class PdfRef {
  constructor(
    readonly num: number,
    readonly gen: number,
  ) {}

  /** The ID that pdf.js gives an object, for example "15R", or "15R2" for generation 2. */
  toId(): string {
    return this.gen === 0 ? `${this.num}R` : `${this.num}R${this.gen}`;
  }

  static fromId(id: string): PdfRef | null {
    const match = /^(\d+)R(\d*)$/.exec(id);
    return match ? new PdfRef(Number(match[1]), match[2] ? Number(match[2]) : 0) : null;
  }
}

export class PdfString {
  constructor(readonly bytes: Uint8Array) {}
}

export class PdfDict {
  readonly entries = new Map<string, PdfValue>();

  constructor(entries?: Iterable<[string, PdfValue]>) {
    for (const [key, value] of entries ?? []) {
      this.entries.set(key, value);
    }
  }

  get(key: string): PdfValue | undefined {
    return this.entries.get(key);
  }

  set(key: string, value: PdfValue): void {
    this.entries.set(key, value);
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  /** A copy that can be changed: arrays and dictionaries in it are copied too. */
  clone(): PdfDict {
    return new PdfDict([...this.entries].map(([key, value]) => [key, cloneValue(value)]));
  }
}

/** A stream: its dictionary and its data, still encoded with the filters of the dictionary. */
export class PdfStream {
  constructor(
    readonly dict: PdfDict,
    readonly data: Uint8Array,
  ) {}
}

export type PdfValue = number | boolean | null | PdfName | PdfString | PdfRef | PdfDict | PdfStream | PdfValue[];

export class PdfSyntaxError extends Error {}

function cloneValue(value: PdfValue): PdfValue {
  if (Array.isArray(value)) {
    return value.map(cloneValue);
  }
  if (value instanceof PdfDict) {
    return value.clone();
  }
  return value;
}

// ------------------------------------------------------------------ parsing

const WHITESPACE = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);
const DELIMITERS = new Set([0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25]);

export function isWhitespace(byte: number): boolean {
  return WHITESPACE.has(byte);
}

function isRegular(byte: number): boolean {
  return !WHITESPACE.has(byte) && !DELIMITERS.has(byte);
}

/** Reads PDF objects from bytes. `resolveLength` gives the value of an indirect /Length of a stream. */
export class PdfParser {
  pos: number;

  constructor(
    readonly bytes: Uint8Array,
    pos = 0,
    private readonly resolveLength?: (ref: PdfRef) => number | undefined,
  ) {
    this.pos = pos;
  }

  /** Skips whitespace and comments. */
  skipSpace(): void {
    const { bytes } = this;
    while (this.pos < bytes.length) {
      const byte = bytes[this.pos];
      if (WHITESPACE.has(byte)) {
        this.pos++;
      } else if (byte === 0x25) {
        while (this.pos < bytes.length && bytes[this.pos] !== 0x0a && bytes[this.pos] !== 0x0d) {
          this.pos++;
        }
      } else {
        return;
      }
    }
  }

  /** The next keyword or number, without moving on. */
  peekToken(): string {
    const start = this.pos;
    this.skipSpace();
    const token = this.readRegular();
    this.pos = start;
    return token;
  }

  /** Reads a keyword such as "obj" or "xref". Throws if it is another one. */
  expectKeyword(keyword: string): void {
    this.skipSpace();
    const token = this.readRegular();
    if (token !== keyword) {
      throw new PdfSyntaxError(`expected "${keyword}" at ${this.pos}, found "${token}"`);
    }
  }

  readInteger(): number {
    this.skipSpace();
    const token = this.readRegular();
    if (!/^[+-]?\d+$/.test(token)) {
      throw new PdfSyntaxError(`expected an integer at ${this.pos}, found "${token}"`);
    }
    return Number(token);
  }

  private readRegular(): string {
    const { bytes } = this;
    const start = this.pos;
    while (this.pos < bytes.length && isRegular(bytes[this.pos])) {
      this.pos++;
    }
    return latin1(bytes.subarray(start, this.pos));
  }

  readValue(): PdfValue {
    this.skipSpace();
    const { bytes } = this;
    if (this.pos >= bytes.length) {
      throw new PdfSyntaxError("unexpected end of the data");
    }
    const byte = bytes[this.pos];
    switch (byte) {
      case 0x2f: // /
        return this.readName();
      case 0x28: // (
        return this.readLiteralString();
      case 0x5b: {
        // [
        this.pos++;
        const array: PdfValue[] = [];
        for (;;) {
          this.skipSpace();
          if (bytes[this.pos] === 0x5d) {
            this.pos++;
            return array;
          }
          array.push(this.readValue());
        }
      }
      case 0x3c: // <
        if (bytes[this.pos + 1] === 0x3c) {
          return this.readDictOrStream();
        }
        return this.readHexString();
      default:
        break;
    }
    const start = this.pos;
    const token = this.readRegular();
    if (token === "") {
      throw new PdfSyntaxError(`unexpected byte 0x${byte.toString(16)} at ${start}`);
    }
    if (token === "true") {
      return true;
    }
    if (token === "false") {
      return false;
    }
    if (token === "null") {
      return null;
    }
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(token)) {
      // "num gen R" is a reference.
      if (/^\d+$/.test(token)) {
        const afterNumber = this.pos;
        this.skipSpace();
        const gen = this.readRegular();
        if (/^\d+$/.test(gen)) {
          this.skipSpace();
          if (this.readRegular() === "R") {
            return new PdfRef(Number(token), Number(gen));
          }
        }
        this.pos = afterNumber;
      }
      return Number(token);
    }
    throw new PdfSyntaxError(`unexpected "${token}" at ${start}`);
  }

  private readName(): PdfName {
    const { bytes } = this;
    this.pos++;
    const out: number[] = [];
    while (this.pos < bytes.length && isRegular(bytes[this.pos])) {
      const byte = bytes[this.pos];
      if (byte === 0x23 && isHex(bytes[this.pos + 1]) && isHex(bytes[this.pos + 2])) {
        out.push(parseInt(latin1(bytes.subarray(this.pos + 1, this.pos + 3)), 16));
        this.pos += 3;
      } else {
        out.push(byte);
        this.pos++;
      }
    }
    return new PdfName(latin1(Uint8Array.from(out)));
  }

  private readLiteralString(): PdfString {
    const { bytes } = this;
    this.pos++;
    const out: number[] = [];
    let depth = 1;
    while (this.pos < bytes.length) {
      let byte = bytes[this.pos++];
      if (byte === 0x28) {
        depth++;
      } else if (byte === 0x29) {
        if (--depth === 0) {
          return new PdfString(Uint8Array.from(out));
        }
      } else if (byte === 0x5c) {
        byte = bytes[this.pos++];
        const escapes: Record<number, number> = { 0x6e: 0x0a, 0x72: 0x0d, 0x74: 0x09, 0x62: 0x08, 0x66: 0x0c };
        if (byte in escapes) {
          out.push(escapes[byte]);
        } else if (byte >= 0x30 && byte <= 0x37) {
          let code = byte - 0x30;
          for (let i = 0; i < 2 && bytes[this.pos] >= 0x30 && bytes[this.pos] <= 0x37; i++) {
            code = code * 8 + (bytes[this.pos++] - 0x30);
          }
          out.push(code & 0xff);
        } else if (byte === 0x0d) {
          // A backslash at the end of a line continues the string.
          if (bytes[this.pos] === 0x0a) {
            this.pos++;
          }
        } else if (byte !== 0x0a) {
          out.push(byte);
        }
        continue;
      } else if (byte === 0x0d) {
        // An end of line in a string is a line feed, whatever its bytes.
        if (bytes[this.pos] === 0x0a) {
          this.pos++;
        }
        byte = 0x0a;
      }
      out.push(byte);
    }
    throw new PdfSyntaxError("unterminated string");
  }

  private readHexString(): PdfString {
    const { bytes } = this;
    this.pos++;
    const digits: number[] = [];
    while (this.pos < bytes.length && bytes[this.pos] !== 0x3e) {
      const byte = bytes[this.pos++];
      if (isHex(byte)) {
        digits.push(parseInt(String.fromCharCode(byte), 16));
      } else if (!WHITESPACE.has(byte)) {
        throw new PdfSyntaxError(`unexpected byte in a hex string at ${this.pos - 1}`);
      }
    }
    this.pos++;
    if (digits.length % 2) {
      digits.push(0);
    }
    const out = new Uint8Array(digits.length / 2);
    for (let i = 0; i < out.length; i++) {
      out[i] = digits[2 * i] * 16 + digits[2 * i + 1];
    }
    return new PdfString(out);
  }

  private readDictOrStream(): PdfDict | PdfStream {
    const { bytes } = this;
    this.pos += 2;
    const dict = new PdfDict();
    for (;;) {
      this.skipSpace();
      if (bytes[this.pos] === 0x3e && bytes[this.pos + 1] === 0x3e) {
        this.pos += 2;
        break;
      }
      const key = this.readValue();
      if (!(key instanceof PdfName)) {
        throw new PdfSyntaxError(`a key of a dictionary is not a name, at ${this.pos}`);
      }
      dict.set(key.name, this.readValue());
    }
    const afterDict = this.pos;
    this.skipSpace();
    if (this.readRegular() !== "stream") {
      this.pos = afterDict;
      return dict;
    }
    // "stream" ends with CR LF or LF.
    if (bytes[this.pos] === 0x0d) {
      this.pos++;
    }
    if (bytes[this.pos] === 0x0a) {
      this.pos++;
    }
    const start = this.pos;
    let length = dict.get("Length");
    if (length instanceof PdfRef) {
      length = this.resolveLength?.(length);
    }
    let end = typeof length === "number" ? start + length : -1;
    if (end < start || end > bytes.length || !this.endstreamFollows(end)) {
      // A wrong /Length: the data ends before "endstream".
      end = findKeyword(bytes, "endstream", start);
      if (end < 0) {
        throw new PdfSyntaxError("stream without endstream");
      }
      while (end > start && (bytes[end - 1] === 0x0a || bytes[end - 1] === 0x0d)) {
        end--;
      }
    }
    this.pos = end;
    this.expectKeyword("endstream");
    return new PdfStream(dict, bytes.slice(start, end));
  }

  private endstreamFollows(pos: number): boolean {
    const saved = this.pos;
    this.pos = pos;
    this.skipSpace();
    const found = this.readRegular() === "endstream";
    this.pos = saved;
    return found;
  }
}

function isHex(byte: number | undefined): boolean {
  return byte !== undefined && ((byte >= 0x30 && byte <= 0x39) || (byte >= 0x41 && byte <= 0x46) || (byte >= 0x61 && byte <= 0x66));
}

export function latin1(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    out += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return out;
}

/** Position of the first `keyword` at or after `from`, or -1. */
export function findKeyword(bytes: Uint8Array, keyword: string, from = 0): number {
  const first = keyword.charCodeAt(0);
  outer: for (let i = bytes.indexOf(first, from); i >= 0; i = bytes.indexOf(first, i + 1)) {
    for (let j = 1; j < keyword.length; j++) {
      if (bytes[i + j] !== keyword.charCodeAt(j)) {
        continue outer;
      }
    }
    return i;
  }
  return -1;
}

/** Position of the last `keyword` before `before`, or -1. */
export function findLastKeyword(bytes: Uint8Array, keyword: string, before = bytes.length): number {
  for (let i = before - keyword.length; i >= 0; i--) {
    let j = 0;
    while (j < keyword.length && bytes[i + j] === keyword.charCodeAt(j)) {
      j++;
    }
    if (j === keyword.length) {
      return i;
    }
  }
  return -1;
}

// ------------------------------------------------------------------ writing

/** The bytes of a value in PDF syntax. A stream gets the /Length of its data. */
export function serialize(value: PdfValue): Uint8Array {
  const parts: (string | Uint8Array)[] = [];
  write(value, parts);
  return concat(parts.map((part) => (typeof part === "string" ? latin1Bytes(part) : part)));
}

function write(value: PdfValue, out: (string | Uint8Array)[]): void {
  if (value === null) {
    out.push("null");
  } else if (typeof value === "boolean") {
    out.push(String(value));
  } else if (typeof value === "number") {
    out.push(formatNumber(value));
  } else if (value instanceof PdfName) {
    out.push(formatName(value.name));
  } else if (value instanceof PdfString) {
    out.push(formatString(value.bytes));
  } else if (value instanceof PdfRef) {
    out.push(`${value.num} ${value.gen} R`);
  } else if (Array.isArray(value)) {
    out.push("[");
    value.forEach((item, i) => {
      if (i > 0) {
        out.push(" ");
      }
      write(item, out);
    });
    out.push("]");
  } else if (value instanceof PdfDict) {
    writeDict(value, out);
  } else if (value instanceof PdfStream) {
    const dict = value.dict.clone();
    dict.set("Length", value.data.length);
    writeDict(dict, out);
    out.push("\nstream\n", value.data, "\nendstream");
  } else {
    // A bug or a damaged edit: writing nothing would make the object
    // unreadable.
    throw new Error(`A value that PDF cannot store: ${String(value)}`);
  }
}

function writeDict(dict: PdfDict, out: (string | Uint8Array)[]): void {
  out.push("<<");
  for (const [key, item] of dict.entries) {
    out.push(formatName(key), " ");
    write(item, out);
    out.push(" ");
  }
  out.push(">>");
}

/** A number without exponent and with at most 6 decimals. */
export function formatNumber(value: number): string {
  if (!Number.isFinite(value)) {
    return "0";
  }
  if (Number.isInteger(value)) {
    return String(value);
  }
  const fixed = value.toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
  return fixed === "-0" ? "0" : fixed;
}

function formatName(name: string): string {
  let out = "/";
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i);
    out += code < 0x21 || code > 0x7e || code === 0x23 || DELIMITERS.has(code) ? `#${code.toString(16).padStart(2, "0")}` : name[i];
  }
  return out;
}

function formatString(bytes: Uint8Array): string {
  const printable = bytes.every((byte) => byte >= 0x20 && byte <= 0x7e);
  if (!printable) {
    return `<${[...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("")}>`;
  }
  return `(${latin1(bytes).replace(/[()\\]/g, (c) => `\\${c}`)})`;
}

export function latin1Bytes(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    out[i] = text.charCodeAt(i) & 0xff;
  }
  return out;
}

export function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let pos = 0;
  for (const part of parts) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

/**
 * A text string (7.9.2.2): PDFDocEncoding if the text is printable ASCII,
 * else UTF-16BE with a byte order mark. Line breaks become CR, as Acrobat
 * writes them.
 */
export function textString(text: string): PdfString {
  const normalized = text.replace(/\r\n?|\n/g, "\r");
  if (/^[\x20-\x7e\r]*$/.test(normalized)) {
    return new PdfString(latin1Bytes(normalized));
  }
  const out = new Uint8Array(2 + normalized.length * 2);
  out[0] = 0xfe;
  out[1] = 0xff;
  for (let i = 0; i < normalized.length; i++) {
    const code = normalized.charCodeAt(i);
    out[2 + 2 * i] = code >> 8;
    out[3 + 2 * i] = code & 0xff;
  }
  return new PdfString(out);
}

/** The text of a text string: UTF-16BE with a byte order mark, UTF-8 with one (PDF 2.0), or PDFDocEncoding (close to Latin-1). */
export function decodeTextString(bytes: Uint8Array): string {
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = "";
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      out += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
    }
    return out;
  }
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder().decode(bytes.subarray(3));
  }
  return latin1(bytes);
}
