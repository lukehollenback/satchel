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
