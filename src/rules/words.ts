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

export const MOTION_WORDS: ReadonlySet<string> = words(
  "idle walk walking run running jump jumping fall falling land landing attack attacking slash " +
    "slashing shoot shooting throw throwing cast casting hurt hit die dying dead death stun " +
    "stunned kick kicking punch slide sliding climb climbing fly flying swim swimming roll dash " +
    "block spawn explosion explode taunt blink blinking move moving loop",
);

export const EXPLICIT_ANIMATION_WORDS: ReadonlySet<string> = words(
  "anim anims animation animations animated sequence sequences frame frames",
);

export const ICON_WORDS: ReadonlySet<string> = words("icon icons");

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
