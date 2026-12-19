import { normalizeRelPath, toSafeRelPath } from "../paths.ts";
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
 * Finds the file that each sidecar path means (spec §6.2). A path that is spelled like a file wins,
 * and that file is then taken. Otherwise the name may have been changed by extraction, or one path
 * may end with the other, which covers wrapper folders that another tool kept or dropped. Case is
 * ignored last. Whatever could mean more than one file is never settled by guessing (AC-S5), and
 * not by elimination either: a taken file still counts as a candidate, but cannot be matched.
 */
export function matchSidecarPaths(
  sidecarPaths: readonly string[],
  filePaths: readonly string[],
): PathMatch {
  // Two spellings with other separators or Unicode forms are one path, and do not compete.
  const spellings = new Map(
    [...new Set(sidecarPaths)].map((path) => [path, normalizeRelPath(path)]),
  );
  const stored = new Set(filePaths);
  const exact = new Set([...spellings.values()].filter((spelling) => stored.has(spelling)));
  const loose = findLoosely(
    new Set([...spellings.values()].filter((spelling) => !exact.has(spelling))),
    filePaths,
  );
  const isRenamed = findRenamed(filePaths);
  const claims = Map.groupBy(
    [...loose].filter(([, finding]) => finding.isOnly),
    ([, finding]) => finding.file,
  );

  const matched = new Map<string, string>();
  const unmatched: string[] = [];
  const ambiguous: string[] = [];
  for (const [original, spelling] of spellings) {
    const finding = loose.get(spelling);
    if (exact.has(spelling)) {
      matched.set(original, spelling);
    } else if (finding === undefined || (finding.isOnly && exact.has(finding.file))) {
      unmatched.push(original);
    } else if (
      finding.isOnly &&
      claims.get(finding.file)?.length === 1 &&
      (isSameButForFolders(spelling, finding.file) || !isRenamed(finding.file))
    ) {
      matched.set(original, finding.file);
    } else {
      ambiguous.push(original);
    }
  }
  return { matched, unmatched, ambiguous };
}

/** Finds the files for paths that are not spelled like any file. */
function findLoosely(
  spellings: ReadonlySet<string>,
  filePaths: readonly string[],
): ReadonlyMap<string, Finding> {
  // Extraction made the pack's paths safe, so a sidecar path only matches after the same change.
  const files = new Map(filePaths.map((file) => [toSafeRelPath(file), file]));
  const wanted = new Map([...spellings].map((spelling) => [spelling, toSafeRelPath(spelling)]));
  const open = new Set([...wanted.values()].filter((path) => !files.has(path)));
  const bySuffix = findBySuffix(open, files, (path) => path);
  const stillOpen = new Set([...open].filter((path) => !bySuffix.has(path)));
  const ignoringCase = findBySuffix(stillOpen, files, (path) => path.toLowerCase());
  return new Map(
    [...wanted].flatMap(([spelling, path]): [string, Finding][] => {
      const file = files.get(path);
      const finding =
        file === undefined
          ? (bySuffix.get(path) ?? ignoringCase.get(path))
          : { file, isOnly: true };
      return finding === undefined ? [] : [[spelling, finding]];
    }),
  );
}

/** True when the two differ only in how many folders are around them. */
function isSameButForFolders(a: string, b: string): boolean {
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}

/**
 * Says whether a file has a twin that extraction had to rename, such as `hero~2.dat` beside
 * `Hero.dat`. Another spelling of its name may then have meant the twin. Nothing records what the
 * archive called it, so a name that had this form from the start counts as well.
 */
function findRenamed(filePaths: readonly string[]): (file: string) => boolean {
  const plainNames = new Set<string>();
  for (const file of filePaths) {
    if (!file.includes("~")) continue;
    for (const path of pathsTo(file.toLowerCase())) {
      const plain = path.replace(/~\d+(\.[^./]*)?$/, "$1");
      if (plain !== path) plainNames.add(plain);
    }
  }
  return (file) =>
    plainNames.size > 0 && pathsTo(file.toLowerCase()).some((path) => plainNames.has(path));
}

/** A path and every folder above it. */
function pathsTo(path: string): string[] {
  const paths = [path];
  for (let at = path.lastIndexOf("/"); at > 0; at = path.lastIndexOf("/", at - 1)) {
    paths.push(path.slice(0, at));
  }
  return paths;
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
  /** Entries that would put files under different licenses into one asset (AC-S10). */
  readonly refused: readonly MatchedEntry[];
  /**
   * The refused entries that lose to an earlier group too, by a file that it has. Their license is
   * left out, or it would apply only when the same sidecar is applied again (spec §6.3).
   */
  readonly beaten: ReadonlySet<MatchedEntry>;
  /** Entries for exactly the files of an asset that a person split or merged. They describe it. */
  readonly wholeAssets: readonly MatchedEntry[];
  /** Entries that would change which files such an asset has. Only their license applies (AC-S16). */
  readonly kept: readonly MatchedEntry[];
  /** The first path of each entry that is refused or kept out, or lost its file to another one. */
  readonly ignored: readonly string[];
}

/** What holds for a file of the pack before the sidecar is applied. */
export interface FileFacts {
  /** The license that applies to it, or null for none. */
  readonly licenseAt: (path: string) => string | null;
  /** All files of its asset when a person split or merged that, or null. */
  readonly groupByPersonAt: (path: string) => readonly string[] | null;
}

const NO_FACTS: FileFacts = { licenseAt: () => null, groupByPersonAt: () => null };

/** The entries of a sidecar that name any file of the pack, in their order. */
export function findEntries(
  { assets = [] }: Pick<Sidecar, "assets">,
  filePaths: readonly string[],
): PathMatch & { readonly entries: readonly MatchedEntry[] } {
  const listed = assets ?? [];
  const { matched, unmatched, ambiguous } = matchSidecarPaths(
    listed.flatMap((asset) => asset.files),
    filePaths,
  );
  const entries = listed.flatMap((asset): MatchedEntry[] => {
    const files = [...new Set(asset.files.flatMap((path) => matched.get(path) ?? []))];
    const primary = matched.get(asset.primary_file ?? "") ?? null;
    return files.length === 0 ? [] : [{ asset, files, primary }];
  });
  return { entries, matched, unmatched, ambiguous };
}

/**
 * Sorts the entries of a sidecar into groups and descriptions, by the files they really have. An
 * entry that is refused or kept out claims nothing, so other entries can still use its files.
 */
export function matchEntries(
  sidecar: Sidecar,
  filePaths: readonly string[],
  { licenseAt, groupByPersonAt }: FileFacts = NO_FACTS,
): MatchedSidecar {
  const { entries, unmatched, ambiguous } = findEntries(sidecar, filePaths);

  const kept: MatchedEntry[] = [];
  const refused: MatchedEntry[] = [];
  const beaten = new Set<MatchedEntry>();
  const wholeAssets: MatchedEntry[] = [];
  const groups: MatchedEntry[] = [];
  const grouped = new Set<string>();
  for (const entry of entries) {
    if (!isGroup(entry)) continue;
    const byPerson = findGroupByPerson(entry, groupByPersonAt);
    const isBeaten = entry.files.some((file) => grouped.has(file));
    if (byPerson !== null && !hasSameFiles(entry.files, byPerson)) {
      // Before the licenses are compared, because its own license still reaches its files.
      kept.push(entry);
    } else if (new Set(entry.files.map(licenseAt)).size > 1) {
      refused.push(entry);
      if (isBeaten) beaten.add(entry);
    } else if (!isBeaten) {
      for (const file of entry.files) grouped.add(file);
      (byPerson === null ? groups : wholeAssets).push(entry);
    }
  }
  const descriptions = new Map<string, MatchedEntry>();
  for (const entry of entries) {
    const [file] = entry.files;
    if (file === undefined || isGroup(entry)) continue;
    if (!grouped.has(file) && !descriptions.has(file)) descriptions.set(file, entry);
  }
  const used = new Set([...groups, ...wholeAssets, ...descriptions.values()]);
  const ignored = entries.filter((entry) => !used.has(entry)).map(entryLabel);
  return {
    groups,
    descriptions,
    unmatched,
    ambiguous,
    refused,
    beaten,
    wholeAssets,
    kept,
    ignored,
  };
}

/** The first asset that a person split or merged and that has a file of the entry. */
function findGroupByPerson(
  { files }: MatchedEntry,
  groupByPersonAt: FileFacts["groupByPersonAt"],
): readonly string[] | null {
  for (const file of files) {
    const group = groupByPersonAt(file);
    if (group !== null) return group;
  }
  return null;
}

/** Both name each file once. */
function hasSameFiles(a: readonly string[], b: readonly string[]): boolean {
  const others = new Set(b);
  return a.length === b.length && a.every((file) => others.has(file));
}

/** True for an entry whose files are to be an asset of their own. Any other only describes one. */
export function isGroup(entry: MatchedEntry): boolean {
  return entry.files.length > 1 || entry.asset.standalone === true;
}

/** How a report names an entry, since its name is optional. */
export function entryLabel(entry: MatchedEntry): string {
  return entry.asset.files[0] ?? "";
}
