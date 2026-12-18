import { crc32 } from "node:zlib";

import sharp from "sharp";

/** A solid PNG. Different colors give different bytes, and so different hashes. */
export function makePng(width: number, height: number, color = "#336699"): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 4, background: color } })
    .png()
    .toBuffer();
}

/** An animated GIF with the given number of 4 by 4 frames, each a different shade. */
export function makeGif(frames: number): Promise<Buffer> {
  const size = 4;
  const bytesPerFrame = size * size * 3;
  const pixels = Buffer.alloc(bytesPerFrame * frames).map((_, at) =>
    Math.floor((Math.floor(at / bytesPerFrame) * 255) / frames),
  );
  return sharp(pixels, {
    raw: { width: size, height: size * frames, channels: 3, pageHeight: size },
  })
    .gif()
    .toBuffer();
}

/** A silent 8-bit mono WAV. */
export function makeWav(seconds: number): Buffer {
  const rate = 8000;
  const length = rate * seconds;
  const wav = Buffer.alloc(44 + length, 128);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + length, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate, 28);
  wav.writeUInt16LE(1, 32);
  wav.writeUInt16LE(8, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(length, 40);
  return wav;
}

/** A GLB that holds only its JSON chunk. */
export function makeGlb(json: unknown): Buffer {
  const text = JSON.stringify(json);
  const chunk = Buffer.from(text.padEnd(Math.ceil(text.length / 4) * 4, " "));
  const header = Buffer.alloc(20);
  header.write("glTF", 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(20 + chunk.length, 8);
  header.writeUInt32LE(chunk.length, 12);
  header.write("JSON", 16);
  return Buffer.concat([header, chunk]);
}

/** A tiny PNG whose header claims another size. */
export async function makeLyingPng(width: number, height: number): Promise<Buffer> {
  const png = await makePng(4, 4);
  png.writeUInt32BE(width, 16);
  png.writeUInt32BE(height, 20);
  // The header's checksum covers its name and its 13 bytes.
  png.writeUInt32BE(crc32(png.subarray(12, 29)), 29);
  return png;
}

/** A PNG with exactly these pixels, four bytes each. */
export function pngFromPixels(width: number, height: number, pixels: Buffer): Promise<Buffer> {
  return sharp(pixels, { raw: { width, height, channels: 4 } })
    .png()
    .toBuffer();
}

export interface Picture {
  readonly width: number;
  /** Of one frame. */
  readonly height: number;
  /** How long each frame is shown. Empty for a still. */
  readonly delays: readonly number[];
  readonly format: string;
  /** Red, green, blue and opacity. */
  readonly at: (x: number, y: number, frame?: number) => readonly number[];
  /** Every color in it, as hex. */
  readonly colors: ReadonlySet<string>;
}

export async function readPicture(image: Buffer): Promise<Picture> {
  const {
    pages = 1,
    pageHeight,
    delay = [],
    format,
  } = await sharp(image, {
    animated: true,
  }).metadata();
  const { data, info } = await sharp(image, { animated: true })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const height = pageHeight ?? info.height;
  const colors = new Set<string>();
  for (let at = 0; at < data.length; at += 4) colors.add(data.toString("hex", at, at + 4));
  return {
    width: info.width,
    height,
    delays: pages > 1 ? delay : [],
    format,
    at: (x, y, frame = 0) => {
      const start = ((frame * height + y) * info.width + x) * 4;
      return [...data.subarray(start, start + 4)];
    },
    colors,
  };
}
