import { isDeepStrictEqual } from "node:util";

import { type AssetDraft, planAssets } from "../plan-assets.ts";
import type { AssetRecord, FileRecord, PackRecord } from "../query/pack-record.ts";
import { inAssetOrder, type PackFile } from "../query/regroup.ts";
import { mapInSteps, type Steps } from "../turns.ts";
import { entryLabel, findEntries, isGroup, type MatchedEntry } from "./match.ts";
import { findHeirs } from "./regroup.ts";
import type { Sidecar } from "./schema.ts";

/** One asset as it has to be after a restore, as far as its files are concerned. */
export interface RestoredGroup {
  /** The asset that it continues, or null for a new one. */
  readonly heir: AssetRecord | null;
  /** Where its files are now. The first one is where its first file is. */
  readonly origins: readonly [AssetRecord, ...AssetRecord[]];
  /** What the sidecar says about it, or null. */
  readonly entry: MatchedEntry | null;
  /** What the rules make of files that the sidecar puts together anew, or null. */
  readonly draft: AssetDraft | null;
  /** In the order of the asset. */
  readonly files: readonly FileRecord[];
  readonly primaryPath: string | null;
}

/** Why a restore drops something. */
export type UnusedReason =
  /** No file of the pack fits a path, or several do. */
  | "no_file"
  | "several_files"
  /** Another entry has the files. */
  | "other_entry"
  /** The files are under different licenses. */
  | "mixed_licenses"
  /** The group is there already, with other frames or forms than the entry names. */
  | "same_group"
  /** The sidecar names the license before, with other terms or details. */
  | "license_twice"
  /** The license has other terms than it is confirmed with. */
  | "confirmation"
  /** The slug beside the name is that of another license. */
  | "other_license"
  /** Nothing in the sidecar names the license. */
  | "unnamed_license";

/** Something that a sidecar says in vain (spec §6.4). */
export interface UnusedPath {
  /** An entry has its first path, and a license its name. */
  readonly path: string;
  readonly reason: UnusedReason;
}

export interface PlannedGroups {
  readonly groups: readonly RestoredGroup[];
  readonly unused: readonly UnusedPath[];
}

/** Files that belong together, before it is known which asset they become. */
interface Part {
  /** The entry that says so, or null for what other entries left of an asset. */
  readonly entry: MatchedEntry | null;
  readonly paths: readonly string[];
}

/**
 * Finds the groups that a pack has to have (spec §6.4). An entry gets exactly its files, whoever
 * grouped them. Files that no entry claims keep their asset, or what is left of it.
 */
export function* planGroups(
  sidecar: Sidecar,
  before: PackRecord,
  files: readonly PackFile[],
  packName: string,
): Steps<PlannedGroups> {
  const places = new Map(
    before.assets.flatMap((asset) => asset.files.map((file) => [file.path, { asset, file }])),
  );
  const placeOf = (path: string) => {
    const place = places.get(path);
    if (!place) throw new Error(`The file "${path}" is in no asset.`);
    return place;
  };
  const originOf = (path: string): AssetRecord => placeOf(path).asset;
  const licenseAt = (path: string): string | null =>
    (originOf(path).license ?? before.license)?.id ?? null;
  yield;
  const { entries, matched, unmatched, ambiguous } = findEntries(
    sidecar,
    files.map((file) => file.path),
  );
  yield;
  const unused: UnusedPath[] = [
    ...unmatched.map((path) => ({ path, reason: "no_file" }) as const),
    ...ambiguous.map((path) => ({ path, reason: "several_files" }) as const),
  ];
  const leaveOut = (entry: MatchedEntry, reason: UnusedReason): void => {
    unused.push({ path: entryLabel(entry), reason });
  };

  const taken = new Set<string>();
  const exact: MatchedEntry[] = [];
  const claim = (entry: MatchedEntry): void => {
    for (const path of entry.files) taken.add(path);
    exact.push(entry);
  };
  for (const entry of entries.filter(isGroup)) {
    const isMixed = !entry.asset.license && new Set(entry.files.map(licenseAt)).size > 1;
    if (entry.files.some((path) => taken.has(path))) leaveOut(entry, "other_entry");
    else if (isMixed && !sidecar.complete) leaveOut(entry, "mixed_licenses");
    else claim(entry);
    yield;
  }
  const draftAt = new Map(
    planAssets(files, packName, { groups: exact }).flatMap((draft) =>
      draft.group.members.map((member) => [member.path, draft] as const),
    ),
  );
  const descriptions = new Map<string, MatchedEntry>();
  for (const entry of entries) {
    const [path] = entry.files;
    if (isGroup(entry) || path === undefined) continue;
    if (taken.has(path) || descriptions.has(path)) leaveOut(entry, "other_entry");
    else if (draftAt.get(path)?.group.members.length === 1) claim(entry);
    else descriptions.set(path, entry);
    yield;
  }

  const parts: Part[] = exact.map((entry) => ({ entry, paths: entry.files }));
  for (const asset of before.assets) {
    const paths = asset.files.map((file) => file.path).filter((path) => !taken.has(path));
    if (paths.length > 0) parts.push({ entry: null, paths });
  }
  const heirs = findHeirs(parts, (part) => part.paths, {
    assetAt: originOf,
    isMainFile: (path) => originOf(path).primaryPath === path,
  });
  yield;

  const groups = yield* mapInSteps(parts, (part): RestoredGroup => {
    const { entry, paths } = part;
    const heir = heirs.get(part) ?? null;
    const origins = [...new Set(paths.map(originOf))] as [AssetRecord, ...AssetRecord[]];
    const current = paths.map((path) => placeOf(path).file);
    const [origin] = origins;
    const isSame = origins.length === 1 && origin.files.length === paths.length;
    const [first = null] = paths;
    const kept = origin.primaryPath;
    const keepsMain =
      kept !== null && paths.includes(kept) && (entry === null || !sidecar.complete);
    const described = entry ?? paths.map((path) => descriptions.get(path)).find(Boolean) ?? null;
    const primaryPath = described?.primary ?? (keepsMain ? kept : first);
    const draft = entry === null ? null : (draftAt.get(first ?? "") ?? null);
    const named = namedPlaces(described, matched);
    const placed =
      entry === null || (isSame && !sidecar.complete) ? current : withPlaces(current, draft, named);
    const isDropped =
      named.size > 0 &&
      placed.some((file) => !isDeepStrictEqual({ ...file, ...named.get(file.path) }, file));
    if (described !== null && isDropped) leaveOut(described, "same_group");
    return {
      heir,
      origins,
      entry: described,
      draft: isSame ? null : draft,
      files: placed.sort((a, b) =>
        inAssetOrder(
          { ...a, isPrimary: a.path === primaryPath },
          { ...b, isPrimary: b.path === primaryPath },
        ),
      ),
      primaryPath,
    };
  });
  // One asset takes the description of only one of its files.
  const used = new Set(groups.map((group) => group.entry));
  for (const entry of descriptions.values()) if (!used.has(entry)) leaveOut(entry, "other_entry");
  return { groups, unused };
}

type Place = Pick<FileRecord, "frameIndex" | "form">;

/** The frames and forms that an entry names, by the file of the pack. */
function namedPlaces(
  entry: MatchedEntry | null,
  matched: ReadonlyMap<string, string>,
): ReadonlyMap<string, Partial<Place>> {
  if (!entry?.asset.frames && !entry?.asset.forms) return new Map();
  const { files, frames, forms } = entry.asset;
  return new Map(
    files.flatMap((name, index) => {
      const path = matched.get(name);
      if (path === undefined) return [];
      const place = {
        ...(frames && { frameIndex: frames[index] ?? null }),
        ...(forms && { form: forms[index] ?? null }),
      };
      return [[path, place] as const];
    }),
  );
}

function withPlaces(
  files: readonly FileRecord[],
  draft: AssetDraft | null,
  named: ReadonlyMap<string, Partial<Place>>,
): FileRecord[] {
  const planned = new Map(draft?.group.members.map((member) => [member.path, member]));
  return files.map(({ id, path }) => ({
    id,
    path,
    frameIndex: planned.get(path)?.frameIndex ?? null,
    form: planned.get(path)?.form ?? null,
    ...named.get(path),
  }));
}
