import { z } from "zod";

import { MAX_DATA_BYTES, MAX_FRAMES } from "./recipes.ts";

/** One frame of a sprite sheet. Packers cut away empty borders and may turn a frame to save room. */
export interface SheetFrame {
  /** Where the frame lies in the sheet, as it is stored there. */
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** How far it has to be turned clockwise to stand upright. */
  readonly turn: 0 | 90 | 270;
  /** Its place in the frame as it was before the borders were cut away, and the size of that. */
  readonly left: number;
  readonly top: number;
  readonly fullWidth: number;
  readonly fullHeight: number;
  /** Null when the data does not say how long it is shown. */
  readonly delayMs: number | null;
}

/** No real frame is larger, and the empty border of one costs memory without being in the file. */
const MAX_FRAME_SIDE = 4096;
const MIN_DELAY_MS = 20;
const MAX_DELAY_MS = 10_000;

/**
 * Reads the first frames from the data beside a sprite sheet, or gives null when it is not data
 * that is understood. The format is told by the content, so that it depends on no file name.
 */
export function parseFrameData(data: Buffer): readonly SheetFrame[] | null {
  if (data.length > MAX_DATA_BYTES) return null;
  const text = data
    .toString("utf8")
    .replace(/^\uFEFF/, "")
    .trim();
  const frames = text.startsWith("{")
    ? parseJson(text)
    : text.startsWith("<")
      ? parseXml(text)
      : parseAtlas(text);
  return frames?.every(isPossible) ? frames : null;
}

function isPossible(frame: SheetFrame): boolean {
  const { width, height, turn, left, top, fullWidth, fullHeight } = frame;
  const [uprightWidth, uprightHeight] = turn === 0 ? [width, height] : [height, width];
  return (
    Object.values(frame).every((value) => value === null || Number.isSafeInteger(value)) &&
    Math.min(frame.x, frame.y, left, top) >= 0 &&
    Math.min(width, height) > 0 &&
    Math.max(fullWidth, fullHeight) <= MAX_FRAME_SIDE &&
    left + uprightWidth <= fullWidth &&
    top + uprightHeight <= fullHeight
  );
}

const size = z.object({ w: z.number(), h: z.number() });
const place = z.object({ x: z.number(), y: z.number() });
const jsonFrame = z.object({
  frame: z.object({ ...place.shape, ...size.shape }),
  rotated: z.boolean().default(false),
  spriteSourceSize: place.optional(),
  sourceSize: size.optional(),
  duration: z.number().optional(),
});
/** The frames are checked one by one, because an error for each wrong one takes much memory. */
const jsonSheet = z.object({
  frames: z.custom<object>((value) => typeof value === "object" && value !== null),
});
/** Some packers list the images, and only one image is beside this data. */
const jsonSheetList = z.object({ textures: z.tuple([jsonSheet]) });

function parseJson(text: string): readonly SheetFrame[] | null {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  const list = jsonSheetList.safeParse(json);
  const sheet = list.success ? list.data.textures[0] : jsonSheet.safeParse(json).data;
  if (!sheet) return null;
  const frames: SheetFrame[] = [];
  for (const value of Object.values(sheet.frames).slice(0, MAX_FRAMES)) {
    const { data } = jsonFrame.safeParse(value);
    if (!data) return null;
    frames.push(toSheetFrame(data));
  }
  return frames;
}

function toSheetFrame(data: z.infer<typeof jsonFrame>): SheetFrame {
  const { rotated, spriteSourceSize, sourceSize, duration } = data;
  const { x, y, w, h } = data.frame;
  return {
    x,
    y,
    // The size is that of the upright frame, which was turned clockwise to store it.
    width: rotated ? h : w,
    height: rotated ? w : h,
    turn: rotated ? 270 : 0,
    left: spriteSourceSize?.x ?? 0,
    top: spriteSourceSize?.y ?? 0,
    fullWidth: sourceSize?.w ?? w,
    fullHeight: sourceSize?.h ?? h,
    delayMs:
      duration === undefined
        ? null
        : Math.round(Math.min(Math.max(duration, MIN_DELAY_MS), MAX_DELAY_MS)),
  };
}

// The lengths are limited, so that data full of unfinished tags is not read again for each of them.
const XML_FRAME = /<SubTexture\s([^<>]{1,2000})>/g;
const XML_ATTRIBUTE = /([A-Za-z]{1,20})\s{0,9}=\s{0,9}"([^"]{0,500})"/g;

function parseXml(text: string): readonly SheetFrame[] | null {
  if (text.split("<TextureAtlas").length !== 2) return null;
  const frames: SheetFrame[] = [];
  for (const [, attributes = ""] of text.matchAll(XML_FRAME)) {
    const values = new Map(
      [...attributes.matchAll(XML_ATTRIBUTE)].map(([, name = "", value = ""]) => [name, value]),
    );
    // Programs do not agree on which way a frame was turned.
    if (values.get("rotated") === "true") return null;
    const read = (name: string, otherwise: number): number => {
      const value = values.get(name);
      return value === undefined ? otherwise : toNumber(value);
    };
    const width = read("width", Number.NaN);
    const height = read("height", Number.NaN);
    frames.push({
      x: read("x", Number.NaN),
      y: read("y", Number.NaN),
      width,
      height,
      turn: 0,
      // The format gives where the full frame starts, seen from the stored part. `0 -` avoids -0.
      left: 0 - read("frameX", 0),
      top: 0 - read("frameY", 0),
      fullWidth: read("frameWidth", width),
      fullHeight: read("frameHeight", height),
      delayMs: null,
    });
    if (frames.length === MAX_FRAMES) break;
  }
  return frames.length === 0 ? null : frames;
}

/** `Number("")` is 0, which would turn a missing value into a place. */
function toNumber(text: string): number {
  return text.trim() === "" ? Number.NaN : Number(text);
}

const ATLAS_PROPERTY = /^[a-z]+$/i;

/** The text format of libGDX, in both its older and its current wording. */
function parseAtlas(text: string): readonly SheetFrame[] | null {
  const lines = text.split(/\r?\n/);
  // An empty line starts the next image.
  if (lines.some((line) => line.trim() === "")) return null;
  const regions: Map<string, string>[] = [];
  // The first line names the image. The properties after it are those of the image.
  for (const line of lines.slice(1)) {
    // One expression for both parts would take minutes for a line with many spaces.
    const colon = line.indexOf(":");
    const name = line.slice(0, Math.max(colon, 0)).trim();
    if (ATLAS_PROPERTY.test(name)) regions.at(-1)?.set(name, line.slice(colon + 1).trim());
    else if (regions.length === MAX_FRAMES) break;
    else regions.push(new Map());
  }
  const frames = regions.map(toAtlasFrame);
  return frames.length === 0 || frames.includes(null) ? null : (frames as SheetFrame[]);
}

function toAtlasFrame(region: ReadonlyMap<string, string>): SheetFrame | null {
  const read = (name: string): number[] => region.get(name)?.split(",").map(toNumber) ?? [];
  const rotate = region.get("rotate") ?? "false";
  if (!["false", "0", "true", "90"].includes(rotate)) return null;
  const isTurned = rotate === "true" || rotate === "90";
  const [x = Number.NaN, y = Number.NaN, w = Number.NaN, h = Number.NaN] = region.has("bounds")
    ? read("bounds")
    : [...read("xy"), ...read("size")];
  const [left = 0, bottom = 0, fullWidth = w, fullHeight = h] = region.has("offsets")
    ? read("offsets")
    : [...read("offset"), ...read("orig")];
  return {
    x,
    y,
    width: isTurned ? h : w,
    height: isTurned ? w : h,
    turn: isTurned ? 90 : 0,
    left,
    top: fullHeight - bottom - h,
    fullWidth,
    fullHeight,
    delayMs: null,
  };
}
