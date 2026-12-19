import { foldName, splitWords } from "./words.ts";

/** A part of a text that people may also write as one word, such as `Stone_wall02`. */
export interface WordRun {
  readonly words: readonly string[];
  /** The words without what separates them, or null when there is only one. */
  readonly joined: string | null;
}

// A dot ends a run, so that a file's extension is a word of its own.
const RUN_SEPARATORS = /[\s/\\.]+/;
/** Marks alone are no word. An invisible one follows many emoji, and FTS5 finds nothing in it. */
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

/** Splits text the way AC-Q1 says. Names are indexed, and queries are read, by this one rule. */
export function wordRuns(text: string): readonly WordRun[] {
  return text
    .normalize("NFKC")
    .split(RUN_SEPARATORS)
    .map((run) => splitWords(run).filter((word) => LETTER_OR_DIGIT.test(word)))
    .filter((words) => words.length > 0)
    .map((words) => ({ words, joined: words.length > 1 ? words.join("") : null }));
}

/** The words that find a text: `Stone_wall02.png` gives `stone wall 02 png stonewall02`. */
export function searchWords(text: string): string {
  const runs = wordRuns(text);
  return [
    ...runs.flatMap((run) => run.words),
    ...runs.flatMap((run) => (run.joined === null ? [] : [run.joined])),
  ].join(" ");
}

/**
 * Whether what was typed begins at one of the words of a name. It does not matter how either of
 * them separates its words, or whether it writes them as one. Every name begins with nothing. Signs
 * alone are no word, so the name itself has to begin with them.
 */
export function beginsAtWord(name: string, typed: string): boolean {
  const wordsOf = (text: string) => wordRuns(text).flatMap((run) => run.words);
  const start = wordsOf(typed).join("");
  if (start === "") return foldName(name).startsWith(foldName(typed));
  const words = wordsOf(name);
  return words.some((_, from) => words.slice(from).join("").startsWith(start));
}

/** Each word of many paths once. The frames of an animation would repeat the same ones. */
export function searchWordsOfPaths(paths: readonly string[]): string {
  return [...new Set(paths.flatMap((path) => searchWords(path).split(" ")))].join(" ");
}

/**
 * A key that sorts names with their numbers in natural order, ignoring case: `Icon 2` comes before
 * `Icon 12`. Each number is led by its length, so that the longer one is the larger one.
 */
export function naturalSortKey(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\d+/g, (digits) => {
      const number = digits.replace(/^0+(?=\d)/, "");
      return `${String.fromCharCode("0".charCodeAt(0) + number.length)}${number}`;
    });
}

/** The items in the natural order of their names. */
export function sortNaturally<T>(items: readonly T[], nameOf: (item: T) => string): readonly T[] {
  return items
    .map((item) => ({ item, key: naturalSortKey(nameOf(item)) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map(({ item }) => item);
}
