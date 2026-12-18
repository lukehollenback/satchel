import { splitPath } from "./path-parts.ts";
import { hasAnyWord, splitWords } from "./words.ts";

const LICENSE_PREFIXES = ["license", "licence", "eula", "terms", "copying"];
/** Names such as `Pack_License.txt`. "Terms" counts only at the start, because it is a common word. */
const LICENSE_WORDS: ReadonlySet<string> = new Set(
  "license licence licenses licences eula copying".split(" "),
);
const LICENSE_EXTENSIONS = new Set(["", ..."txt md rtf html htm pdf doc docx odt".split(" ")]);
const URL_PATTERN = /https?:\/\/[^\s<>"'`]+/gi;
const TRAILING_PUNCTUATION = /[.,;:!?]$/;
const CLOSERS: Readonly<Record<string, string>> = { ")": "(", "]": "[", "}": "{" };

/** Looks like a license by name only. It never sets a license (spec §5.3). */
export function isLicenseFile(path: string): boolean {
  const { base, ext } = splitPath(path);
  if (!LICENSE_EXTENSIONS.has(ext)) return false;
  const name = base.toLowerCase();
  return (
    LICENSE_PREFIXES.some((prefix) => name.startsWith(prefix)) ||
    hasAnyWord(splitWords(base), LICENSE_WORDS)
  );
}

/**
 * What two spellings of one web address have in common (spec §7), or null when it is none. It is
 * only for comparing.
 */
export function addressKey(url: string): string | null {
  const parsed = URL.parse(url);
  if (!parsed) return null;
  const host = parsed.host.replace(/^www\./, "");
  return `${host}${parsed.pathname.replace(/\/+$/, "")}${parsed.search}`;
}

/** Drops trailing punctuation and closing brackets that have no opener, in one pass. */
function trimTrailing(url: string): string {
  const counts = new Map<string, number>();
  for (const char of url) counts.set(char, (counts.get(char) ?? 0) + 1);
  let end = url.length;
  while (end > 0) {
    const last = url.charAt(end - 1);
    const opener = CLOSERS[last];
    const unbalanced = opener !== undefined && (counts.get(last) ?? 0) > (counts.get(opener) ?? 0);
    if (!TRAILING_PUNCTUATION.test(last) && !unbalanced) break;
    counts.set(last, (counts.get(last) ?? 1) - 1);
    end--;
  }
  return url.slice(0, end);
}

/** Gives each different address as it is found, so a caller can stop before all are in memory. */
export function* extractUrls(text: string): Generator<string> {
  const found = new Set<string>();
  for (const match of text.matchAll(URL_PATTERN)) {
    const url = trimTrailing(match[0]);
    // Nothing after the scheme means there is no address to keep.
    if (!/^https?:\/\/[^\s/?#]/i.test(url) || found.has(url)) continue;
    found.add(url);
    yield url;
  }
}
