import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import sharp, { type Sharp, type SharpOptions } from "sharp";

import { readFont } from "./font-file.ts";
import { parseFrameData, type SheetFrame } from "./frame-data.ts";
import { MAX_FRAMES, type PreviewSize, type Recipe } from "./recipes.ts";

/** Everything that a preview is drawn from. The files are content only, so nothing beside them. */
export interface RenderRequest {
  readonly recipe: Recipe;
  readonly isPixelArt: boolean;
  readonly size: PreviewSize;
  readonly files: readonly Buffer[];
}

// sharp keeps what it has read for the next time, but each file is drawn only once here, and one
// unpacked image can take 400 MB.
sharp.cache(false);

const MAX_PIXELS = 100_000_000;
/**
 * A sheet that plays is in memory at least twice while it is read, and then with its frames. One of
 * this size stays below the limit of memory, and needs most of it as a WebP. Frames that overlap can
 * take more than the sheet has, and then the limit ends the drawing.
 */
const MAX_PLAYED_PIXELS = 8192 * 4096;
const READ: SharpOptions = { limitInputPixels: MAX_PIXELS, failOn: "error" };
const FORMATS = new Set(["png", "jpeg", "webp", "gif", "svg", "tiff", "heif"]);
const FRAME_DELAY_MS = 100;
/** Browsers show a frame that is to be shown for no time at all for this long. */
const SHORTEST_DELAY_MS = 10;
const QUALITY = 80;
const SVG_DENSITY = 72;
const MAX_DENSITY = 100_000;

interface Size {
  readonly width: number;
  readonly height: number;
}

type Style = Pick<RenderRequest, "isPixelArt" | "size">;

/**
 * Draws a preview as WebP. It runs in a process of its own (see `render-process.ts`), because
 * sharp cannot be stopped and hostile files can crash it. `folder` is an empty one to work in.
 */
export async function renderPreview(request: RenderRequest, folder: string): Promise<Buffer> {
  const [first, ...others] = request.files;
  if (first === undefined) throw new Error("There is no file to draw.");
  if (request.recipe === "font") return drawFont(first, request.size, folder);
  if (request.recipe === "frames") {
    const stills = await Promise.all(request.files.map(openStill));
    return drawFrames(
      stills.map((still) => ({ ...still, delayMs: FRAME_DELAY_MS })),
      request,
    );
  }
  if (request.recipe === "sheet") {
    const sheet = await openStill(first);
    const frames = chooseFrames(sheet, others);
    if (frames.length > 1) return drawFrames(await cutSheet(sheet, frames, request), request);
  }
  return drawImage(first, request);
}

/** Something that can be drawn at any size, as four bytes for each pixel. */
interface Still extends Size {
  readonly draw: (size: Size, isPixelArt: boolean) => Promise<Buffer>;
}

interface Frame extends Still {
  readonly delayMs: number;
}

/** Reads only the header, so that a size that is too large is noticed before memory is used. */
async function readHeader(file: Buffer) {
  const header = await sharp(file, { ...READ, limitInputPixels: false }).metadata();
  if (!FORMATS.has(header.format)) throw new Error("It is not an image that can be shown.");
  const isVector = header.format === "svg";
  const { autoOrient, pages = 1, pageHeight } = header;
  // Other formats use pages for other things, such as the sheets of a scan.
  const isAnimated = pages > 1 && ["gif", "webp"].includes(header.format);
  const size = { width: autoOrient.width, height: pageHeight ?? autoOrient.height };
  const pixels = size.width * size.height;
  if (!isVector && pixels > MAX_PIXELS) {
    throw new Error(`The image has ${size.width} by ${size.height} pixels, which is too many.`);
  }
  return {
    size,
    isVector,
    /** Whether it is stored on its side or mirrored. */
    isTurned: (header.orientation ?? 1) !== 1,
    pages: isAnimated ? Math.min(pages, MAX_FRAMES, Math.floor(MAX_PIXELS / pixels)) : 1,
    delays: header.delay ?? [],
  };
}

async function openStill(file: Buffer): Promise<Still> {
  const { size, isVector, isTurned } = await readHeader(file);
  return {
    ...size,
    draw: async (target, isPixelArt) => {
      // An SVG is drawn at the size that is needed. Its density decides how large it comes out.
      const density = isVector ? SVG_DENSITY * (longer(target) / longer(size)) : SVG_DENSITY;
      const image = sharp(file, {
        ...READ,
        density: Math.min(Math.max(density, 1), MAX_DENSITY),
        // Being ready to turn an image costs a copy of it, also when there is nothing to turn.
        autoOrient: isTurned,
      });
      if (isPixelArt && !isVector) return scalePixels(await toPixels(image), size, target);
      return toPixels(image.resize({ ...target, fit: "fill" }));
    },
  };
}

function toPixels(image: Sharp): Promise<Buffer> {
  return image.toColourspace("srgb").ensureAlpha().raw({ depth: "uchar" }).toBuffer();
}

const fromPixels = (pixels: Buffer, { width, height }: Size): Sharp =>
  sharp(pixels, { raw: { width, height, channels: 4 } });

/**
 * Scales without smoothing, by taking for each pixel the one that lies under its middle. sharp
 * multiplies colors with their opacity and divides them again, which changes them (AC-Q13).
 */
function scalePixels(pixels: Buffer, from: Size, to: Size): Buffer {
  if (from.width === to.width && from.height === to.height) return pixels;
  const result = Buffer.alloc(to.width * to.height * 4);
  const columns = Array.from(
    { length: to.width },
    (_, x) => Math.floor(((x + 0.5) * from.width) / to.width) * 4,
  );
  let at = 0;
  for (let y = 0; y < to.height; y += 1) {
    const row = Math.floor(((y + 0.5) * from.height) / to.height) * from.width * 4;
    for (const column of columns) {
      result.writeUInt32LE(pixels.readUInt32LE(row + column), at);
      at += 4;
    }
  }
  return result;
}

const longer = ({ width, height }: Size): number => Math.max(width, height);

/** How large an image is shown: smaller when it has to be, and larger only as whole pixels. */
function scaleOf(original: Size, { isPixelArt, size }: Style): number {
  const scale = size / longer(original);
  if (scale < 1) return scale;
  return isPixelArt ? Math.floor(scale) : 1;
}

function scaled({ width, height }: Size, scale: number): Size {
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/** Pixel art is stored without loss, because WebP would otherwise change its colors. */
const webpOptions = (isPixelArt: boolean) =>
  isPixelArt ? { lossless: true } : { quality: QUALITY };

async function drawImage(file: Buffer, style: Style): Promise<Buffer> {
  const { size, isVector, pages, delays } = await readHeader(file);
  const target = scaled(size, isVector ? style.size / longer(size) : scaleOf(size, style));
  const options = webpOptions(style.isPixelArt);
  if (pages === 1) {
    const pixels = await (await openStill(file)).draw(target, style.isPixelArt);
    return fromPixels(pixels, target).webp(options).toBuffer();
  }
  const delay = Array.from({ length: pages }, (_, page) => {
    const own = delays[page] ?? FRAME_DELAY_MS;
    return own <= SHORTEST_DELAY_MS ? FRAME_DELAY_MS : own;
  });
  const image = sharp(file, { ...READ, pages });
  if (!style.isPixelArt) {
    return image
      .resize({ ...target, fit: "fill" })
      .webp({ ...options, loop: 0, delay })
      .toBuffer();
  }
  // The frames lie below each other.
  const strip = await toPixels(image);
  const frameBytes = size.width * size.height * 4;
  const frames = delay.map((delayMs, page) => ({
    ...size,
    delayMs,
    draw: async (wanted: Size) =>
      scalePixels(strip.subarray(page * frameBytes, (page + 1) * frameBytes), size, wanted),
  }));
  return drawFrames(frames, style);
}

/** Puts each frame in the middle of a canvas that all of them fit on, and plays them in order. */
async function drawFrames(frames: readonly Frame[], style: Style): Promise<Buffer> {
  const canvas = {
    width: Math.max(...frames.map((frame) => frame.width)),
    height: Math.max(...frames.map((frame) => frame.height)),
  };
  const scale = scaleOf(canvas, style);
  const target = scaled(canvas, scale);
  const strip = Buffer.alloc(target.width * target.height * 4 * frames.length);
  // One after the other, because a frame can need a lot of memory until it is made smaller.
  for (const [index, frame] of frames.entries()) {
    const size = scaled(frame, scale);
    copyPixels(
      { pixels: await frame.draw(size, style.isPixelArt), width: size.width, left: 0, top: 0 },
      {
        pixels: strip,
        width: target.width,
        left: Math.floor((target.width - size.width) / 2),
        top: index * target.height + Math.floor((target.height - size.height) / 2),
      },
      size,
    );
  }
  const height = target.height * frames.length;
  const raw = { width: target.width, height, channels: 4, pageHeight: target.height } as const;
  return sharp(strip, { raw })
    .webp({
      ...webpOptions(style.isPixelArt),
      loop: 0,
      delay: frames.map((frame) => frame.delayMs),
    })
    .toBuffer();
}

interface PixelArea {
  readonly pixels: Buffer;
  /** Of the whole picture that the area is in. */
  readonly width: number;
  readonly left: number;
  readonly top: number;
}

function copyPixels(from: PixelArea, to: PixelArea, { width, height }: Size): void {
  for (let row = 0; row < height; row += 1) {
    const start = ((from.top + row) * from.width + from.left) * 4;
    const target = ((to.top + row) * to.width + to.left) * 4;
    from.pixels.copy(to.pixels, target, start, start + width * 4);
  }
}

/** The frames in the first data that has several, all of them inside the sheet, or none. */
function chooseFrames(sheet: Size, data: readonly Buffer[]): readonly SheetFrame[] {
  const isInside = (frame: SheetFrame): boolean =>
    frame.x + frame.width <= sheet.width && frame.y + frame.height <= sheet.height;
  if (sheet.width * sheet.height > MAX_PLAYED_PIXELS) return [];
  for (const file of data) {
    const frames = parseFrameData(file);
    if (frames && frames.length > 1 && frames.every(isInside)) return frames;
  }
  return [];
}

async function cutSheet(
  sheet: Still,
  frames: readonly SheetFrame[],
  { isPixelArt }: Style,
): Promise<readonly Frame[]> {
  // The sheet is read once and not for each of its frames.
  const pixels = { pixels: await sheet.draw(sheet, isPixelArt), width: sheet.width };
  const largest = Math.max(...frames.map((frame) => frame.fullWidth * frame.fullHeight));
  // The frames are drawn one after the other, so one piece of memory is enough for all of them.
  const canvas = Buffer.alloc(largest * 4);
  return frames.map((frame) => ({
    width: frame.fullWidth,
    height: frame.fullHeight,
    delayMs: frame.delayMs ?? FRAME_DELAY_MS,
    draw: async (size) => {
      const full = { width: frame.fullWidth, height: frame.fullHeight };
      const whole = canvas.subarray(0, full.width * full.height * 4).fill(0);
      const place = { pixels: whole, width: full.width, left: frame.left, top: frame.top };
      const stored = { ...pixels, left: frame.x, top: frame.y };
      if (frame.turn === 0) copyPixels(stored, place, frame);
      else {
        const cut = Buffer.alloc(frame.width * frame.height * 4);
        copyPixels(stored, { pixels: cut, width: frame.width, left: 0, top: 0 }, frame);
        const upright = { width: frame.height, height: frame.width };
        const turned = await toPixels(fromPixels(cut, frame).rotate(frame.turn));
        copyPixels({ pixels: turned, width: upright.width, left: 0, top: 0 }, place, upright);
      }
      if (isPixelArt) return scalePixels(whole, full, size);
      return toPixels(fromPixels(whole, full).resize({ ...size, fit: "fill" }));
    },
  }));
}

/** How much of the picture the line may take, so that a border stays free. */
const LINE_WIDTH = 0.88;
const LINE_HEIGHT = 0.36;

async function drawFont(file: Buffer, size: PreviewSize, folder: string): Promise<Buffer> {
  const { bytes, sample } = readFont(file);
  const path = join(folder, "font");
  await writeFile(path, bytes);
  const draw = (font: { fontfile?: string }) =>
    sharp({
      text: {
        text: sample,
        font: "sans",
        width: Math.round(size * LINE_WIDTH),
        height: Math.round(size * LINE_HEIGHT),
        wrap: "none",
        ...font,
      },
    })
      .toColourspace("b-w")
      .raw()
      .toBuffer({ resolveWithObject: true });
  // The text library does not say when it cannot use a font. It draws the line with whatever it
  // has instead, and that is what comes out without the font (AC-Q14). This has to come first,
  // because the font stays loaded.
  const without = await draw({});
  const line = await draw({ fontfile: path });
  if (line.data.equals(without.data)) throw new Error("The font could not be drawn.");
  const { width, height, channels } = line.info;
  // The line is white on black.
  const ink = await sharp(line.data, { raw: { width, height, channels } })
    .negate()
    .png()
    .toBuffer();
  return sharp({
    create: { width: size, height: size / 2, channels: 3, background: "white" },
  })
    .composite([{ input: ink }])
    .webp(webpOptions(false))
    .toBuffer();
}
