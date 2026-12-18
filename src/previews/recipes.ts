import { createHash } from "node:crypto";

import type { PreviewAsset, PreviewAssetFile } from "../query/previews.ts";
import { mediaClassOf, splitPath } from "../rules/path-parts.ts";
import { choosePreviewFile, isPixelArt } from "../rules/previews.ts";

/** The side of the square that a preview fits into, in pixels. */
export type PreviewSize = 256 | 1024;
export const PREVIEW_SIZES: readonly PreviewSize[] = [256, 1024];

/** Raise this when previews come out differently. All are then made again, failed ones too. */
const RECIPE_VERSION = 1;

/** How many frames of an animation a preview plays (spec §8). */
export const MAX_FRAMES = 60;
/** Data that is larger is not about the frames of one image. */
export const MAX_DATA_BYTES = 1024 * 1024;

export type Recipe = "image" | "frames" | "sheet" | "font";

export interface PreviewPlan {
  readonly recipe: Recipe;
  readonly isPixelArt: boolean;
  /** What the recipe needs, in this order. A sheet has its image and then all that may be its frame data. */
  readonly files: readonly PreviewAssetFile[];
}

/**
 * In this order, when a sheet has data in several formats. The first that can be read is used, since
 * a JSON file beside an atlas can also hold a skeleton.
 */
const FRAME_DATA = ["json", "atlas", "xml"];

/** Decides what an asset is shown by, or null when none of its files can be drawn (spec §8). */
export function planPreview(asset: PreviewAsset): PreviewPlan | null {
  const { files } = asset;
  const shown = choosePreviewFile(files);
  if (shown === null) return null;
  if (mediaClassOf(splitPath(shown.path).ext) === "font") {
    return { recipe: "font", isPixelArt: false, files: [shown] };
  }
  // The same file decides here as on the card of the asset, so that both scale it alike.
  const primary = files.find((file) => file.isPrimary);
  const { width, height } = primary && primary.width !== null ? primary : shown;
  const isPixel = isPixelArt({ ...asset, width, height, path: shown.path });
  const plan = (recipe: Recipe, needed: readonly PreviewAssetFile[]): PreviewPlan => ({
    recipe,
    isPixelArt: isPixel,
    files: needed,
  });

  const frames = files
    .filter((file) => file.frameIndex !== null && choosePreviewFile([file]) !== null)
    .sort((a, b) => (a.frameIndex ?? 0) - (b.frameIndex ?? 0));
  if (frames.length > 1) return plan("frames", frames.slice(0, MAX_FRAMES));
  const data = asset.kind === "model" ? [] : findFrameData(files, shown);
  return data.length > 0 ? plan("sheet", [shown, ...data]) : plan("image", [shown]);
}

function findFrameData(
  files: readonly PreviewAssetFile[],
  image: PreviewAssetFile,
): readonly PreviewAssetFile[] {
  const place = ({ path }: PreviewAssetFile): string => {
    const { folders, base } = splitPath(path);
    return [...folders, base.toLowerCase()].join("/");
  };
  const beside = files.filter(
    (file) => file.size <= MAX_DATA_BYTES && place(file) === place(image),
  );
  return FRAME_DATA.flatMap((ext) => beside.filter((file) => splitPath(file.path).ext === ext));
}

/** The name of a preview in the cache. It says what is drawn and how, but not for which asset. */
export function previewKey(plan: PreviewPlan, size: PreviewSize): string {
  const hashes = plan.files.map((file) => file.sha256);
  return toKey([plan.recipe, plan.isPixelArt, size, ...hashes]);
}

/** The key of a picture that the browser takes of a model. Its main file comes first. */
export function capturedKey({ files }: PreviewAsset, size: PreviewSize): string {
  const primary = files.filter((file) => file.isPrimary).map((file) => file.sha256);
  const others = files.filter((file) => !file.isPrimary).map((file) => file.sha256);
  return toKey(["captured", size, ...primary, ...others.sort()]);
}

function toKey(parts: readonly unknown[]): string {
  const text = JSON.stringify([RECIPE_VERSION, ...parts]);
  return createHash("sha256").update(text).digest("hex");
}
