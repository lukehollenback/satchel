import { inflateSync } from "node:zlib";

/** A font that can be loaded from a file, and a line of text that it has the characters for. */
export interface ReadableFont {
  readonly bytes: Buffer;
  readonly sample: string;
}

const SAMPLE = "AaBbGg 123";
/** With fewer characters of the sample than this, a font is one of icons or of another script. */
const MIN_SAMPLE_CHARACTERS = 3;
const OTHER_CHARACTERS = 8;
/** What can be seen by itself. The three signs that have a meaning in Pango markup are left out. */
const SHOWABLE = /^(?![&<>])[\p{L}\p{N}\p{P}\p{S}\p{Co}]$/u;

const MAX_TABLES = 256;
const MAX_FONT_BYTES = 128 * 1024 * 1024;
/** A hostile font can list the same characters again and again. */
const MAX_CHARACTERS_READ = 200_000;

/** Throws an error for a person to read when the bytes are not a font. */
export function readFont(file: Buffer): ReadableFont {
  let bytes: Buffer;
  let characters: ReadonlySet<number>;
  try {
    bytes = file.toString("latin1", 0, 4) === "wOFF" ? unpackWoff(file) : file;
    characters = new Set(listCharacters(findCharacterMap(bytes)));
  } catch (cause) {
    throw new Error("It is not a font that can be read.", { cause });
  }
  return { bytes, sample: chooseSample(characters) };
}

function chooseSample(characters: ReadonlySet<number>): string {
  const known = [...SAMPLE].filter((text) => characters.has(text.codePointAt(0) ?? 0)).join("");
  if (known.trim().length >= MIN_SAMPLE_CHARACTERS) return known.trim();
  const others: string[] = [];
  for (const character of characters) {
    const text = String.fromCodePoint(character);
    if (SHOWABLE.test(text)) others.push(text);
    if (others.length === OTHER_CHARACTERS) break;
  }
  if (others.length === 0) throw new Error("The font has no characters that can be shown.");
  return others.join("");
}

/** Turns a WOFF file into the font that it was made from. The text library reads only those. */
function unpackWoff(file: Buffer): Buffer {
  const count = file.readUInt16BE(12);
  if (count > MAX_TABLES) throw new Error("It has too many tables.");
  const head = Buffer.alloc(12 + count * 16);
  file.copy(head, 0, 4, 8);
  const power = Math.floor(Math.log2(count));
  head.writeUInt16BE(count, 4);
  head.writeUInt16BE(16 * 2 ** power, 6);
  head.writeUInt16BE(power, 8);
  head.writeUInt16BE(16 * (count - 2 ** power), 10);
  const tables: Buffer[] = [];
  let offset = head.length;
  for (let index = 0; index < count; index += 1) {
    const entry = 44 + index * 20;
    const start = file.readUInt32BE(entry + 4);
    const packedLength = file.readUInt32BE(entry + 8);
    const length = file.readUInt32BE(entry + 12);
    if (offset + length > MAX_FONT_BYTES) throw new Error("It is too large.");
    const packed = file.subarray(start, start + packedLength);
    const table = packedLength < length ? inflateSync(packed, { maxOutputLength: length }) : packed;
    if (table.length !== length) throw new Error("A table is not complete.");
    const at = 12 + index * 16;
    file.copy(head, at, entry, entry + 4);
    file.copy(head, at + 4, entry + 16, entry + 20);
    head.writeUInt32BE(offset, at + 8);
    head.writeUInt32BE(length, at + 12);
    const padding = Buffer.alloc((4 - (length % 4)) % 4);
    tables.push(table, padding);
    offset += length + padding.length;
  }
  return Buffer.concat([head, ...tables]);
}

/** The best table that maps characters to glyphs. */
function findCharacterMap(font: Buffer): Buffer {
  // A collection starts with the places of its fonts, and the first one is shown.
  const start = font.toString("latin1", 0, 4) === "ttcf" ? font.readUInt32BE(12) : 0;
  const count = font.readUInt16BE(start + 4);
  for (let index = 0; index < count; index += 1) {
    const entry = start + 12 + index * 16;
    if (font.toString("latin1", entry, entry + 4) !== "cmap") continue;
    const table = font.subarray(font.readUInt32BE(entry + 8));
    const maps: { readonly map: Buffer; readonly rank: number }[] = [];
    for (let n = 0; n < Math.min(table.readUInt16BE(2), MAX_TABLES); n += 1) {
      const map = table.subarray(table.readUInt32BE(4 + n * 8 + 4));
      const rank = [12, 4, 6, 0].indexOf(map.readUInt16BE(0));
      if (rank !== -1) maps.push({ map, rank });
    }
    const [best] = maps.sort((a, b) => a.rank - b.rank);
    if (best) return best.map;
  }
  throw new Error("It has no table of characters that can be read.");
}

/** The characters that have a glyph, in the order of the table. */
function* listCharacters(map: Buffer): Generator<number> {
  let read = 0;
  for (const [character, hasGlyph] of readCharacterMap(map)) {
    if (hasGlyph()) yield character;
    read += 1;
    if (read === MAX_CHARACTERS_READ) return;
  }
}

function* readCharacterMap(map: Buffer): Generator<readonly [number, () => boolean]> {
  const format = map.readUInt16BE(0);
  if (format === 12) {
    for (let n = 0; n < map.readUInt32BE(12); n += 1) {
      const group = 16 + n * 12;
      const first = map.readUInt32BE(group);
      const last = Math.min(map.readUInt32BE(group + 4), 0x10ffff);
      const glyph = map.readUInt32BE(group + 8);
      for (let at = first; at <= last; at += 1) yield [at, () => glyph + at - first !== 0];
    }
  } else if (format === 4) {
    const twice = map.readUInt16BE(6);
    for (let n = 0; n < twice; n += 2) {
      const last = map.readUInt16BE(14 + n);
      const first = map.readUInt16BE(16 + twice + n);
      const delta = map.readUInt16BE(16 + twice * 2 + n);
      const rangeAt = 16 + twice * 3 + n;
      const range = map.readUInt16BE(rangeAt);
      for (let at = first; at <= Math.min(last, 0xfffe); at += 1) {
        yield [
          at,
          () =>
            range === 0
              ? ((at + delta) & 0xffff) !== 0
              : map.readUInt16BE(rangeAt + range + (at - first) * 2) !== 0,
        ];
      }
    }
  } else if (format === 6) {
    const first = map.readUInt16BE(6);
    for (let n = 0; n < map.readUInt16BE(8); n += 1) {
      yield [first + n, () => map.readUInt16BE(10 + n * 2) !== 0];
    }
  } else {
    for (let n = 0; n < 256; n += 1) yield [n, () => map.readUInt8(6 + n) !== 0];
  }
}
