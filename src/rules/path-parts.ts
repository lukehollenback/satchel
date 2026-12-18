// Path and extension helpers shared by the rule modules. Paths are pack-relative and use `/`.

export type MediaClass = "image" | "audio" | "font";

const MEDIA_EXTENSIONS: Readonly<Record<MediaClass, readonly string[]>> = {
  image: [
    "png",
    "jpg",
    "jpeg",
    "webp",
    "gif",
    "bmp",
    "tga",
    "tif",
    "tiff",
    "svg",
    "psd",
    "ai",
    "eps",
    "aseprite",
    "ase",
  ],
  audio: ["wav", "ogg", "mp3", "flac", "m4a", "aif", "aiff"],
  font: ["ttf", "otf", "woff", "woff2"],
};

const CLASS_BY_EXTENSION: ReadonlyMap<string, MediaClass> = new Map(
  (Object.keys(MEDIA_EXTENSIONS) as MediaClass[]).flatMap((mediaClass) =>
    MEDIA_EXTENSIONS[mediaClass].map((ext) => [ext, mediaClass] as const),
  ),
);

export interface PathParts {
  /** Folder names from the pack root down to the file. */
  readonly folders: readonly string[];
  /** The file name without its last extension. */
  readonly base: string;
  /** The last extension, lowercase and without the dot. Empty when there is none. */
  readonly ext: string;
}

export function splitPath(path: string): PathParts {
  const segments = path.split("/");
  const file = segments.pop() ?? "";
  const dot = file.lastIndexOf(".");
  // A leading dot (".gitignore") or a trailing dot is not an extension.
  const hasExt = dot > 0 && dot < file.length - 1;
  return {
    folders: segments,
    base: hasExt ? file.slice(0, dot) : file,
    ext: hasExt ? file.slice(dot + 1).toLowerCase() : "",
  };
}

export function mediaClassOf(ext: string): MediaClass | null {
  return CLASS_BY_EXTENSION.get(ext) ?? null;
}

/** True when a folder name is just a file format, such as `PNG`. */
export function isFormatName(name: string): boolean {
  return CLASS_BY_EXTENSION.has(name.toLowerCase());
}

export interface TrailingNumber {
  readonly stem: string;
  readonly number: number;
}

// More than nine digits is an id or a timestamp, never a frame number, and is not split.
const TRAILING_NUMBER = /^(.*?)[\s_\-.]*(?:\((\d+)\)|(\d+))$/u;
const MAX_FRAME_DIGITS = 9;

/**
 * Splits `Walk_00`, `Walk (1)` and `Crystal12` into a stem and the last run of digits. The stem
 * may be empty for a name that is only a number.
 */
export function parseTrailingNumber(base: string): TrailingNumber | null {
  const match = TRAILING_NUMBER.exec(base);
  if (!match) return null;
  const digits = match[2] ?? match[3];
  if (digits === undefined || digits.length > MAX_FRAME_DIGITS) return null;
  return { stem: match[1] ?? "", number: Number.parseInt(digits, 10) };
}

export function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

const SIZE_SUFFIX = /(?:[\s_\-@.]+(?:\d+x\d+|\d+px|\d+x)|\d+x\d+)$/i;

export interface SizeSuffix {
  readonly stem: string;
  /** The size token, lowercase, or null when the name has no size suffix. */
  readonly size: string | null;
}

/** Splits `Sword_64x64` into `Sword` and `64x64`. A name that is only a size is left whole. */
export function splitSizeSuffix(base: string): SizeSuffix {
  const match = SIZE_SUFFIX.exec(base);
  if (!match || match.index === 0) return { stem: base, size: null };
  return {
    stem: base.slice(0, match.index),
    size: match[0].replace(/^[\s_\-@.]+/, "").toLowerCase(),
  };
}
