import type { FileGroup } from "./grouping.ts";
import { isFormatName, parseTrailingNumber, splitPath } from "./path-parts.ts";
import { isShadowFolder, isSizeToken, MOTION_WORDS, splitWords, splitWordsRaw } from "./words.ts";

// Only reached when a pack name has no words at all, so an asset still never ends up as a number.
const LAST_RESORT_NAME = "Asset";

const NUMERIC = /^\p{N}+$/u;

function isNumber(word: string): boolean {
  return NUMERIC.test(word);
}

/** Folders such as `PNG`, `without_shadow`, `64x64` and `PNG Sequences` say nothing about the asset. */
function isNoiseFolder(folder: string): boolean {
  if (isFormatName(folder) || isShadowFolder(folder) || isSizeToken(folder)) return true;
  return splitWords(folder).every(
    (word) => isNumber(word) || isFormatName(word) || word === "sequence" || word === "sequences",
  );
}

function capitalize(word: string): string {
  if (isNumber(word) || (word.length > 1 && word === word.toUpperCase())) return word;
  return word.charAt(0).toUpperCase() + word.slice(1);
}

/** The words of the nearest meaningful folder that adds something to `nameWords`. */
function nearestFolderWords(folders: readonly string[], nameWords: readonly string[]): string[] {
  const known = new Set(nameWords.map((word) => word.toLowerCase()));
  for (const folder of [...folders].reverse()) {
    if (isNoiseFolder(folder)) continue;
    const words = splitWordsRaw(folder);
    if (words.every((word) => known.has(word.toLowerCase()))) continue;
    return words;
  }
  return [];
}

export function deriveName(group: FileGroup, packName: string): string {
  const { folders, base } = splitPath(group.primary);
  const isAnimation = group.rule === "animation";
  const stem = isAnimation ? (parseTrailingNumber(base)?.stem ?? base) : base;

  const raw = splitWordsRaw(stem);
  let firstWord = 0;
  while (firstWord < raw.length && isNumber(raw[firstWord] ?? "")) firstWord++;
  const own = raw.slice(firstWord);

  // Only a number is left, or an animation is named for nothing but its motion.
  const needsContext =
    own.length === 0 || (isAnimation && own.every((word) => MOTION_WORDS.has(word.toLowerCase())));
  let words = own;
  if (needsContext) {
    const context = nearestFolderWords(folders, own);
    const prefix = context.length > 0 ? context : splitWordsRaw(packName);
    // A bare animation has no number worth keeping, but a bare asset does.
    words = [...prefix, ...own, ...(own.length === 0 && !isAnimation ? raw : [])];
  }
  return words.length > 0 ? words.map(capitalize).join(" ") : LAST_RESORT_NAME;
}
