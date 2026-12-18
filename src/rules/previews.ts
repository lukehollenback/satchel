import { splitPath } from "./path-parts.ts";
import { splitWords } from "./words.ts";

/** What sharp can read. The other images, such as `psd`, need a program of their own. */
const READABLE_IMAGES = new Set([
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
  "svg",
  "tif",
  "tiff",
  "avif",
]);

/** The fonts that can be drawn. WOFF2 needs a decoder that sharp does not have (spec §8). */
const READABLE_FONTS = new Set(["ttf", "otf", "woff"]);

interface SourceFile {
  readonly path: string;
  readonly isPrimary: boolean;
}

/**
 * The file that an asset's preview is made from, or null when no file can give one (spec §8). It is
 * the primary file if that can be read, then the first image by path, then the first font. Models
 * have no preview of their own yet, so one with a texture shows that.
 */
export function choosePreviewFile<T extends SourceFile>(files: readonly T[]): T | null {
  let best: T | null = null;
  let bestRank = Number.POSITIVE_INFINITY;
  for (const file of files) {
    const rank = rankOf(file);
    if (rank < bestRank || (rank === bestRank && best !== null && file.path < best.path)) {
      best = file;
      bestRank = rank;
    }
  }
  return best;
}

/** Infinity for a file that gives no preview, so it is never chosen. */
function rankOf({ path, isPrimary }: SourceFile): number {
  const { ext } = splitPath(path);
  const isImage = READABLE_IMAGES.has(ext);
  if (!isImage && !READABLE_FONTS.has(ext)) return Number.POSITIVE_INFINITY;
  if (isPrimary) return 0;
  return isImage ? 1 : 2;
}

const PIXEL_ART_MAX_SIDE = 128;
const PIXEL_ART_WORDS = /\bpixel ?art\b/;

/**
 * True when an asset is to be scaled without smoothing. Most small images are drawn pixel by pixel,
 * and a style or a tag can say so of a large one.
 */
export function isPixelArt(asset: {
  readonly width: number | null;
  readonly height: number | null;
  readonly style: string | null;
  /** The asset's tags and those of its pack. */
  readonly tags: readonly string[];
  /** The file that the asset is shown by. An SVG scales without loss, so it is never pixel art. */
  readonly path: string;
}): boolean {
  const { width, height, style, tags, path } = asset;
  if (splitPath(path).ext === "svg") return false;
  if (width !== null && height !== null && Math.max(width, height) <= PIXEL_ART_MAX_SIDE) {
    return true;
  }
  return [style ?? "", ...tags].some((text) => PIXEL_ART_WORDS.test(splitWords(text).join(" ")));
}
