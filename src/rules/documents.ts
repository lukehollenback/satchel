import { splitPath } from "./path-parts.ts";
import { splitWords } from "./words.ts";

const README_EXTENSIONS = new Set(["", ..."txt md rtf html htm pdf doc docx odt".split(" ")]);
const README = /\bread ?me\b/;

/** Looks like a note to the person who got the pack, by its name only. */
export function isReadme(path: string): boolean {
  const { base, ext } = splitPath(path);
  return README_EXTENSIONS.has(ext) && README.test(splitWords(base).join(" "));
}
