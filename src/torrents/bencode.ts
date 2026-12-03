// Strict bencode reader for hostile input: .torrent files, tracker answers and peer messages.

export type Bvalue = number | Buffer | Bvalue[] | Bdict;
/** Keys are latin1, so binary keys (tracker scrapes) survive. */
export type Bdict = Map<string, Bvalue>;

const DEPTH = 64;
const VALUES = 2_000_000;

export interface Decoded {
  value: Bvalue;
  /** Where the value ended; a peer message carries raw bytes after it. */
  end: number;
  /** Byte range of each value of the outer dictionary: an info hash covers the exact bytes. */
  spans: Map<string, [number, number]>;
}

export function decode(input: Buffer): Decoded {
  let at = 0;
  let count = 0;
  const spans = new Map<string, [number, number]>();
  const bad = () => new Error("invalid bencode");
  const digits = (end: number): number => {
    const stop = input.indexOf(end, at);
    if (stop < 0 || stop - at > 20) throw bad();
    const text = input.toString("latin1", at, stop);
    if (!/^(0|-?[1-9]\d*)$/.test(text)) throw bad();
    at = stop + 1;
    const n = Number(text);
    if (!Number.isSafeInteger(n)) throw bad();
    return n;
  };
  const bytes = (): Buffer => {
    const length = digits(0x3a);
    if (length < 0 || at + length > input.length) throw bad();
    at += length;
    return input.subarray(at - length, at);
  };
  const read = (depth: number): Bvalue => {
    if (depth > DEPTH || ++count > VALUES || at >= input.length) throw bad();
    const c = input[at]!;
    if (c === 0x69) { at++; return digits(0x65); }
    if (c === 0x6c) {
      at++;
      const list: Bvalue[] = [];
      while (input[at] !== 0x65) list.push(read(depth + 1));
      at++;
      return list;
    }
    if (c === 0x64) {
      at++;
      const dict: Bdict = new Map();
      while (input[at] !== 0x65) {
        const key = bytes().toString("latin1");
        if (dict.has(key)) throw bad();
        const start = at;
        dict.set(key, read(depth + 1));
        if (depth === 0) spans.set(key, [start, at]);
      }
      at++;
      return dict;
    }
    return bytes();
  };
  const value = read(0);
  return { value, end: at, spans };
}

/** Writes the few shapes this server sends; dictionary keys go out sorted, as the format asks. */
export function encode(value: number | string | Buffer | readonly unknown[] | { [key: string]: unknown }): Buffer {
  if (typeof value === "number") return Buffer.from(`i${value}e`);
  if (typeof value === "string") return encode(Buffer.from(value));
  if (Buffer.isBuffer(value)) return Buffer.concat([Buffer.from(`${value.length}:`), value]);
  if (Array.isArray(value)) return Buffer.concat([Buffer.from("l"), ...value.map((v) => encode(v as never)), Buffer.from("e")]);
  const dict = value as { [key: string]: unknown };
  return Buffer.concat([Buffer.from("d"), ...Object.keys(dict).sort().flatMap((key) => [encode(key), encode(dict[key] as never)]), Buffer.from("e")]);
}

export const isDict = (v: Bvalue | undefined): v is Bdict => v instanceof Map;
export const num = (v: Bvalue | undefined): number | null => (typeof v === "number" ? v : null);
export const buf = (v: Bvalue | undefined): Buffer | null => (Buffer.isBuffer(v) ? v : null);
