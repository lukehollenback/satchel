import { deflateSync } from "node:zlib";

type Point = readonly [x: number, y: number];

const EM = 1000;
/** One outline each, clockwise. All fill the same box, so only the shape tells fonts apart. */
const SHAPES = {
  block: [
    [0, 0],
    [0, 800],
    [800, 800],
    [800, 0],
  ],
  triangle: [
    [0, 0],
    [400, 800],
    [800, 0],
  ],
} satisfies Record<string, readonly Point[]>;

export type FontShape = keyof typeof SHAPES;

const u16 = (...values: number[]): Buffer => {
  const bytes = Buffer.alloc(values.length * 2);
  for (const [index, value] of values.entries()) bytes.writeUInt16BE(value & 0xffff, index * 2);
  return bytes;
};
const u32 = (...values: number[]): Buffer => {
  const bytes = Buffer.alloc(values.length * 4);
  for (const [index, value] of values.entries()) bytes.writeUInt32BE(value, index * 4);
  return bytes;
};

function outline(points: readonly Point[]): Buffer {
  const steps = (axis: 0 | 1) => points.map((p, n) => p[axis] - (points[n - 1]?.[axis] ?? 0));
  const bytes = Buffer.concat([
    u16(1, 0, 0, 800, 800, points.length - 1, 0),
    Buffer.alloc(points.length, 1),
    u16(...steps(0), ...steps(1)),
  ]);
  return Buffer.concat([bytes, Buffer.alloc((4 - (bytes.length % 4)) % 4)]);
}

/** Maps one unbroken range of characters to the only visible glyph. */
function characterMap(first: number, last: number): Buffer {
  const segments = u16(4, 4, 1, 0, last, 0xffff, 0, first, 0xffff, 0, 1, 4, 0);
  const glyphs = u16(...Array.from({ length: last - first + 1 }, () => 1));
  const map = Buffer.concat([u16(4, 6 + segments.length + glyphs.length, 0), segments, glyphs]);
  return Buffer.concat([u16(0, 1, 3, 1), u32(12), map]);
}

function names(family: string): Buffer {
  const values = [family, "Regular", `${family} 1`, family, "1.0", family.replaceAll(" ", "")];
  const texts = values.map((value) => Buffer.from(value, "utf16le").swap16());
  let offset = 0;
  const records = texts.map((text, index) => {
    const record = u16(3, 1, 0x409, index + 1, text.length, offset);
    offset += text.length;
    return record;
  });
  return Buffer.concat([u16(0, texts.length, 6 + texts.length * 12), ...records, ...texts]);
}

/** A TrueType font in which every character of a range looks the same. It is made here, so it needs no license. */
export function makeFont(shape: FontShape, characters: readonly [string, string]): Buffer {
  const [first, last] = characters.map((text) => text.codePointAt(0) ?? 0) as [number, number];
  const glyph = outline(SHAPES[shape]);
  const os2 = Buffer.alloc(78);
  os2.writeUInt16BE(EM, 2);
  os2.writeUInt16BE(400, 4);
  os2.writeUInt16BE(5, 6);
  u16(0x40, first, last, 800, 0xff38, 0, 800, 200).copy(os2, 62);
  const tables: Record<string, Buffer> = {
    "OS/2": os2,
    cmap: characterMap(first, last),
    glyf: glyph,
    head: Buffer.concat([
      u32(0x10000, 0x10000, 0, 0x5f0f3cf5),
      u16(0, EM),
      Buffer.alloc(16),
      u16(0, 0, 800, 800, 0, 8, 2, 1, 0),
    ]),
    hhea: Buffer.concat([
      u32(0x10000),
      u16(800, -200, 0, 900, 0, 0, 800, 1, 0, 0, 0, 0, 0, 0, 0, 2),
    ]),
    hmtx: u16(900, 0, 900, 0),
    loca: u32(0, 0, glyph.length),
    maxp: Buffer.concat([u32(0x10000), u16(2, 4, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0)]),
    // Every one has the same name, so that a mix-up of fonts would show.
    name: names("Satchel Test"),
    post: Buffer.concat([u32(0x30000), Buffer.alloc(28)]),
  };
  const entries = Object.entries(tables);
  let offset = 12 + entries.length * 16;
  const directory: Buffer[] = [];
  const data: Buffer[] = [];
  for (const [tag, table] of entries) {
    directory.push(Buffer.from(tag, "latin1"), u32(0, offset, table.length));
    const padded = Buffer.concat([table, Buffer.alloc((4 - (table.length % 4)) % 4)]);
    data.push(padded);
    offset += padded.length;
  }
  return Buffer.concat([u32(0x10000), u16(entries.length, 128, 3, 32), ...directory, ...data]);
}

/** The same font as WOFF, with each table compressed when that makes it smaller. */
export function toWoff(font: Buffer): Buffer {
  const count = font.readUInt16BE(4);
  let offset = 44 + count * 20;
  const directory: Buffer[] = [];
  const data: Buffer[] = [];
  for (let at = 12; at < 12 + count * 16; at += 16) {
    const start = font.readUInt32BE(at + 8);
    const table = font.subarray(start, start + font.readUInt32BE(at + 12));
    const deflated = deflateSync(table);
    const packed = deflated.length < table.length ? deflated : table;
    directory.push(font.subarray(at, at + 4), u32(offset, packed.length, table.length, 0));
    const padded = Buffer.concat([packed, Buffer.alloc((4 - (packed.length % 4)) % 4)]);
    data.push(padded);
    offset += padded.length;
  }
  const head = Buffer.alloc(44);
  head.write("wOFF", "latin1");
  font.copy(head, 4, 0, 4);
  head.writeUInt32BE(offset, 8);
  head.writeUInt16BE(count, 12);
  head.writeUInt32BE(font.length, 16);
  return Buffer.concat([head, ...directory, ...data]);
}
