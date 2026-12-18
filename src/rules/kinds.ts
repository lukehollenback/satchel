import type { FileGroup } from "./grouping.ts";
import { mediaClassOf, splitPath } from "./path-parts.ts";
import { splitWords } from "./words.ts";

export const ASSET_KINDS = [
  "sprite",
  "spritesheet",
  "tileset",
  "background",
  "icon",
  "texture",
  "material",
  "model",
  "animation",
  "hdri",
  "audio_sfx",
  "audio_music",
  "font",
  "ui",
  "vfx",
  "shader",
  "other",
] as const;

export type AssetKind = (typeof ASSET_KINDS)[number];

type ImageKind = "spritesheet" | "tileset" | "background" | "icon" | "ui" | "texture" | "vfx";

// Listed in priority order for when one name holds words for two kinds.
const IMAGE_KIND_WORDS: readonly (readonly [ImageKind, ReadonlySet<string>])[] = [
  ["spritesheet", new Set(["spritesheet", "sheet"])],
  ["tileset", new Set(["tile", "tiles", "tileset", "tilesets"])],
  ["background", new Set(["background", "backgrounds", "bg", "parallax"])],
  ["icon", new Set(["icon", "icons", "avatar", "avatars", "portrait", "portraits"])],
  ["ui", new Set(["ui", "gui", "hud", "button", "buttons", "panel", "cursor"])],
  ["texture", new Set(["texture", "textures", "albedo", "normal", "roughness", "metallic"])],
  ["vfx", new Set(["vfx", "fx", "effect", "effects"])],
];

const MUSIC_WORDS = new Set(["music", "theme", "bgm", "ost", "ambient"]);
const MODEL_EXTENSIONS = new Set(["glb", "gltf", "fbx", "obj", "blend", "dae"]);
const HDRI_EXTENSIONS = new Set(["hdr", "exr"]);
const MUSIC_MIN_MS = 30_000;
const BACKGROUND_MIN_WIDTH = 1500;
const BACKGROUND_MIN_RATIO = 1.2;
const NON_ASSET_NAMES = new Set(["thumbs.db", "desktop.ini"]);
const NON_ASSET_EXTENSIONS = new Set(["url", "lnk", "webloc", "txt", "md", "rtf", "html", "htm"]);

/** Word lists for the file name, then each folder from nearest to farthest, then the pack. */
function wordLevels(path: string, packName: string): string[][] {
  const { folders, base } = splitPath(path);
  return [base, ...[...folders].reverse(), packName].map(splitWords);
}

function anyLevelHasWord(levels: readonly string[][], wanted: ReadonlySet<string>): boolean {
  return levels.some((words) => words.some((word) => wanted.has(word)));
}

function imageKindFromWords(levels: readonly string[][]): ImageKind | null {
  for (const words of levels) {
    for (const [kind, wanted] of IMAGE_KIND_WORDS) {
      if (words.some((word) => wanted.has(word))) return kind;
    }
  }
  return null;
}

export function deriveKind(input: {
  group: FileGroup;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  packName: string;
}): AssetKind {
  const { group, width, height, durationMs, packName } = input;
  const { ext } = splitPath(group.primary);
  const mediaClass = mediaClassOf(ext);
  const levels = wordLevels(group.primary, packName);

  if (mediaClass === "audio") {
    const isMusic =
      anyLevelHasWord(levels, MUSIC_WORDS) || (durationMs !== null && durationMs >= MUSIC_MIN_MS);
    return isMusic ? "audio_music" : "audio_sfx";
  }
  if (mediaClass === "font") return "font";
  if (MODEL_EXTENSIONS.has(ext)) return "model";
  if (HDRI_EXTENSIONS.has(ext)) return "hdri";
  if (mediaClass !== "image") return "other";

  if (group.rule === "animation") return "animation";
  const fromWords = imageKindFromWords(levels);
  if (fromWords) return fromWords;
  if (group.rule === "sheet") return "spritesheet";
  const isWide =
    width !== null &&
    height !== null &&
    height > 0 &&
    width >= BACKGROUND_MIN_WIDTH &&
    width / height > BACKGROUND_MIN_RATIO;
  return isWide ? "background" : "sprite";
}

export function isNonAsset(path: string): boolean {
  const { ext } = splitPath(path);
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  return NON_ASSET_NAMES.has(name) || NON_ASSET_EXTENSIONS.has(ext);
}
