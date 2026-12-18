import { splitPath } from "./path-parts.ts";

const LICENSE_PREFIXES = ["license", "licence", "eula", "terms", "copying"];
const LICENSE_EXTENSIONS = new Set(["", "txt", "md", "rtf", "html", "htm", "pdf"]);
const URL_PATTERN = /https?:\/\/[^\s<>"'`]+/gi;
const TRAILING_PUNCTUATION = /[.,;:!?]$/;
const CLOSERS: Readonly<Record<string, string>> = { ")": "(", "]": "[", "}": "{" };

/** Looks like a license by name only. It never sets a license (spec §5.3). */
export function isLicenseFile(path: string): boolean {
  const { base, ext } = splitPath(path);
  const name = base.toLowerCase();
  return LICENSE_PREFIXES.some((prefix) => name.startsWith(prefix)) && LICENSE_EXTENSIONS.has(ext);
}

function trimTrailing(url: string): string {
  let end = url;
  for (;;) {
    const last = end.charAt(end.length - 1);
    const opener = CLOSERS[last];
    const unbalanced =
      opener !== undefined && end.split(last).length - 1 > end.split(opener).length - 1;
    if (TRAILING_PUNCTUATION.test(end) || unbalanced) end = end.slice(0, -1);
    else return end;
  }
}

export function extractUrls(text: string): readonly string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(URL_PATTERN)) {
    const url = trimTrailing(match[0]);
    // Nothing after the scheme means there is no address to keep.
    if (/^https?:\/\/[^\s/?#]/i.test(url)) found.add(url);
  }
  return [...found];
}
