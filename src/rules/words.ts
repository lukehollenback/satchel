// One definition of a "word" for grouping, naming and kinds, so they cannot disagree.

/** Splits camel case, letters from digits, and every other character, keeping the original case. */
export function splitWordsRaw(text: string): string[] {
  const spaced = text
    .replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2")
    .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2");
  return spaced.match(/[\p{L}\p{M}]+|\p{N}+/gu) ?? [];
}

/** The lowercase words that rules compare against. */
export function splitWords(text: string): string[] {
  return splitWordsRaw(text).map((word) => word.toLowerCase());
}

function words(list: string): ReadonlySet<string> {
  return new Set(list.split(" "));
}

// `stuned` is a common misspelling of `stunned` in real packs.
export const MOTION_WORDS: ReadonlySet<string> = words(
  "idle walk walking run running jump jumping fall falling land landing attack attacking slash " +
    "slashing shoot shooting throw throwing cast casting hurt hit die dying dead death stun " +
    "stunned stuned kick kicking punch slide sliding climb climbing fly flying swim swimming roll dash " +
    "block spawn explosion explode taunt blink blinking move moving loop",
);

export const EXPLICIT_ANIMATION_WORDS: ReadonlySet<string> = words(
  "anim anims animation animations animated sequence sequences frame frames",
);

export const ICON_WORDS: ReadonlySet<string> = words("icon icons");

/** Names that are equal but for case and spacing give the same key, so `Tile Sets` is `tilesets`. */
export function foldName(name: string): string {
  return name.normalize("NFKC").toLowerCase().replace(/\s+/g, "");
}

export function hasAnyWord(found: readonly string[], wanted: ReadonlySet<string>): boolean {
  return found.some((word) => wanted.has(word));
}

const SHADOW_FOLDER_WORDS = words("with without no shadow shadows");

/** `shadow`, `without_shadow` and the like. */
export function isShadowFolder(name: string): boolean {
  const found = splitWords(name);
  return (
    found.length > 0 &&
    found.every((word) => SHADOW_FOLDER_WORDS.has(word)) &&
    found.some((word) => word.startsWith("shadow"))
  );
}

const SIZE_TOKEN = /^(?:\d+x\d+|\d+px|\d+x)$/i;

/** `64x64`, `32px` or `2x`. */
export function isSizeToken(text: string): boolean {
  return SIZE_TOKEN.test(text);
}

const BACKGROUND_WORDS = words("background backgrounds bg");

/** `without background`, `no_bg` or `w o background`: the version with the backdrop removed. */
export function isWithoutBackgroundFolder(name: string): boolean {
  const found = splitWords(name);
  const last = found[found.length - 1];
  const lead = found.slice(0, -1).join(" ");
  return (
    last !== undefined && BACKGROUND_WORDS.has(last) && ["without", "no", "w o"].includes(lead)
  );
}

/**
 * `with background`, or just `background`. Whether it really is a version of something depends
 * on a `without` folder sitting beside it, which only the caller can see.
 */
export function isWithBackgroundFolder(name: string): boolean {
  const found = splitWords(name);
  const last = found[found.length - 1];
  const lead = found.slice(0, -1).join(" ");
  return last !== undefined && BACKGROUND_WORDS.has(last) && (lead === "" || lead === "with");
}

/** True when any of the pack-relative paths sits under a `without background` folder. */
export function anyUnderWithoutBackground(paths: readonly string[]): boolean {
  return paths.some((path) => path.split("/").slice(0, -1).some(isWithoutBackgroundFolder));
}
