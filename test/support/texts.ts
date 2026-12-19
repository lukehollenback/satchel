/** Words that are small in the middle of a title. */
const SMALL = new Set(
  "a an and as at but by for from in into is it of on or per than the to with".split(" "),
);

/**
 * Whether a text is written as spec §11.4 has it (AC-U160): in Title Case, or as one full sentence.
 * A single word or a number is a title.
 */
export function isWellWritten(text: string): boolean {
  if (/[.?!]$/.test(text)) return /^["“(]?[\p{Lu}\d]/u.test(text);
  // A path, a variable and the arrow of a link back are no words.
  const words = text.split(/\s+/).filter((word) => /^["“(]?\p{L}/u.test(word));
  const last = words.length - 1;
  return words.every((word, place) => {
    const isSmall = SMALL.has(word.toLowerCase());
    if (isSmall && place > 0 && place < last) return true;
    return /^["“(]?\p{Lu}/u.test(word);
  });
}

/** Attributes whose value a person reads or hears. */
const TOLD = "aria-label|title|placeholder|label|addLabel|fact|alt|name";

/**
 * The texts that a component holds: what is written between its tags, and the attributes that a
 * person reads. A text with a value in it is checked up to that value, so it is left out here.
 */
export function textsIn(source: string): readonly string[] {
  // The name of a glyph is for the code.
  const code = source.replaceAll(/\/\*[\s\S]*?\*\/|(?<=^|\s)\/\/.*$|<Glyph name="/gm, "");
  const between = [...code.matchAll(/(?<!\w)<\/?[A-Za-z][^<>]*>([^<>{}]*)(?=<\/?[A-Za-z])/g)];
  const attributes = [...code.matchAll(new RegExp(`\\b(?:${TOLD})="([^"]+)"`, "g"))];
  return (
    [...between, ...attributes]
      .map(([, text = ""]) => text.replaceAll(/\s+/g, " ").trim())
      // Code stands between two elements of a function too, and begins with what ends the first one.
      .filter((text) => /\p{L}/u.test(text) && !/^[;),]/.test(text))
  );
}
