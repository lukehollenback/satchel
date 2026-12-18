import { toSafeRelPath } from "../paths.ts";
import type { Sidecar, SidecarAsset } from "./schema.ts";

export interface PathMatch {
  /** The pack's file for each sidecar path, as the sidecar spells it. */
  readonly matched: ReadonlyMap<string, string>;
  readonly unmatched: readonly string[];
  /** Paths that could mean more than one file. */
  readonly ambiguous: readonly string[];
}

/** One of the files found for a path, and whether there are others. */
interface Finding {
  readonly file: string;
  readonly isOnly: boolean;
}

/**
 * Finds the file that each sidecar path means (spec §6.2). An exact match wins. Otherwise one path
 * may end with the other, which covers wrapper folders that another tool kept or dropped, and case
 * is ignored last. More than one candidate is never settled by guessing (AC-S5).
 */
export function matchSidecarPaths(
  sidecarPaths: readonly string[],
  filePaths: readonly string[],
): PathMatch {
  // Extraction made the pack's paths safe, so a sidecar path only matches after the same change.
  const files = new Map(filePaths.map((file) => [toSafeRelPath(file), file]));
  const wanted = new Map([...new Set(sidecarPaths)].map((path) => [path, toSafeRelPath(path)]));
  const open = new Set([...wanted.values()].filter((path) => !files.has(path)));
  const bySuffix = findBySuffix(open, files, (path) => path);
  const stillOpen = new Set([...open].filter((path) => !bySuffix.has(path)));
  const ignoringCase = findBySuffix(stillOpen, files, (path) => path.toLowerCase());

  const matched = new Map<string, string>();
  const unmatched: string[] = [];
  const ambiguous: string[] = [];
  for (const [original, path] of wanted) {
    const exact = files.get(path);
    const finding = bySuffix.get(path) ?? ignoringCase.get(path);
    if (exact !== undefined) matched.set(original, exact);
    else if (finding === undefined) unmatched.push(original);
    else if (finding.isOnly) matched.set(original, finding.file);
    else ambiguous.push(original);
  }
  return { matched, unmatched, ambiguous };
}

/**
 * Finds files that end with a wanted path, or that a wanted path ends with. Both directions look
 * up the few endings of one path in an index of the other side, so no two lists are compared pair
 * by pair, however many files share a name.
 */
function findBySuffix(
  wanted: ReadonlySet<string>,
  files: ReadonlyMap<string, string>,
  toKey: (path: string) => string,
): ReadonlyMap<string, Finding> {
  const found = new Map<string, Finding>();
  if (wanted.size === 0) return found;
  const note = (map: Map<string, Finding>, key: string, file: string): void => {
    const known = map.get(key);
    if (known === undefined) map.set(key, { file, isOnly: true });
    else if (known.file !== file) map.set(key, { ...known, isOnly: false });
  };

  const wantedKeys = new Set([...wanted].map(toKey));
  const filesByKey = new Map<string, Finding>();
  const foundByKey = new Map<string, Finding>();
  let deepest = 0;
  for (const [path, file] of files) {
    const key = toKey(path);
    const endings = endingsOf(key);
    deepest = Math.max(deepest, endings.length);
    note(filesByKey, key, file);
    for (const ending of endings) if (wantedKeys.has(ending)) note(foundByKey, ending, file);
  }
  for (const path of wanted) {
    const key = toKey(path);
    // A sidecar path can be far deeper than any file, and only endings as short as a file count.
    for (const ending of endingsOf(key, deepest)) {
      const finding = filesByKey.get(ending);
      if (finding === undefined) continue;
      note(foundByKey, key, finding.file);
      if (!finding.isOnly) foundByKey.set(key, finding);
    }
    const finding = foundByKey.get(key);
    if (finding !== undefined) found.set(path, finding);
  }
  return found;
}

/** The last one, two, three and more segments of a path, shortest first, up to `limit` of them. */
function endingsOf(path: string, limit = Number.POSITIVE_INFINITY): string[] {
  const endings: string[] = [];
  let at = path.length;
  while (at > 0 && endings.length < limit) {
    at = path.lastIndexOf("/", at - 1);
    endings.push(path.slice(at + 1));
    if (at === -1) break;
  }
  return endings;
}

/** A sidecar entry with the files of the pack that it names. */
export interface MatchedEntry {
  readonly asset: SidecarAsset;
  /** In the order of the sidecar, each once. */
  readonly files: readonly string[];
  readonly primary: string | null;
}

export interface MatchedSidecar {
  /** Entries whose files are an asset of their own. No file is in two of them. */
  readonly groups: readonly MatchedEntry[];
  /** Entries that only describe whichever asset their file is in, by that file (spec §6.1). */
  readonly descriptions: ReadonlyMap<string, MatchedEntry>;
  readonly unmatched: readonly string[];
  readonly ambiguous: readonly string[];
  /** The first path of each entry that lost its file to another entry. */
  readonly ignored: readonly string[];
}

/** Sorts the entries of a sidecar into groups and descriptions, by the files they really have. */
export function matchEntries(sidecar: Sidecar, filePaths: readonly string[]): MatchedSidecar {
  const assets = sidecar.assets ?? [];
  const { matched, unmatched, ambiguous } = matchSidecarPaths(
    assets.flatMap((asset) => asset.files),
    filePaths,
  );
  const entries = assets.flatMap((asset): MatchedEntry[] => {
    const files = [...new Set(asset.files.flatMap((path) => matched.get(path) ?? []))];
    const primary = matched.get(asset.primary_file ?? "") ?? null;
    return files.length === 0 ? [] : [{ asset, files, primary }];
  });

  const grouped = new Set<string>();
  const groups = entries.filter((entry) => {
    if (!isGroup(entry) || entry.files.some((file) => grouped.has(file))) return false;
    for (const file of entry.files) grouped.add(file);
    return true;
  });
  const descriptions = new Map<string, MatchedEntry>();
  for (const entry of entries) {
    const [file] = entry.files;
    if (file === undefined || isGroup(entry)) continue;
    if (!grouped.has(file) && !descriptions.has(file)) descriptions.set(file, entry);
  }
  const used = new Set([...groups, ...descriptions.values()]);
  const ignored = entries.filter((entry) => !used.has(entry)).map(entryLabel);
  return { groups, descriptions, unmatched, ambiguous, ignored };
}

function isGroup(entry: MatchedEntry): boolean {
  return entry.files.length > 1 || entry.asset.standalone === true;
}

/** How a report names an entry, since its name is optional. */
export function entryLabel(entry: MatchedEntry): string {
  return entry.asset.files[0] ?? "";
}
