import { type AssetDraft, planAssets } from "../plan-assets.ts";
import type { AssetRecord, FileRecord, PackRecord } from "../query/pack-record.ts";
import { inAssetOrder, type PackFile } from "../query/regroup.ts";
import { findEntries, isGroup, type MatchedEntry } from "./match.ts";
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
export function planGroups(
  sidecar: Sidecar,
  before: PackRecord,
  files: readonly PackFile[],
  packName: string,
): readonly RestoredGroup[] {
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
  const { entries, matched } = findEntries(
    sidecar,
    files.map((file) => file.path),
  );

  const taken = new Set<string>();
  const exact: MatchedEntry[] = [];
  const claim = (entry: MatchedEntry): void => {
    for (const path of entry.files) taken.add(path);
    exact.push(entry);
  };
  for (const entry of entries.filter(isGroup)) {
    if (entry.files.some((path) => taken.has(path))) continue;
    const isMixed = !entry.asset.license && new Set(entry.files.map(licenseAt)).size > 1;
    if (!isMixed || sidecar.complete) claim(entry);
  }
  const draftAt = new Map(
    planAssets(files, packName, { groups: exact }).flatMap((draft) =>
      draft.group.members.map((member) => [member.path, draft] as const),
    ),
  );
  const descriptions = new Map<string, MatchedEntry>();
  for (const entry of entries) {
    const [path] = entry.files;
    if (isGroup(entry) || path === undefined || taken.has(path) || descriptions.has(path)) continue;
    if (draftAt.get(path)?.group.members.length === 1) claim(entry);
    else descriptions.set(path, entry);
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

  return parts.map((part): RestoredGroup => {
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
    const placed =
      entry === null || (isSame && !sidecar.complete)
        ? current
        : withPlaces(current, draft, namedPlaces(entry, matched));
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
}

type Place = Pick<FileRecord, "frameIndex" | "form">;

/** The frames and forms that an entry names, by the file of the pack. */
function namedPlaces(
  { asset: { files, frames, forms } }: MatchedEntry,
  matched: ReadonlyMap<string, string>,
): ReadonlyMap<string, Partial<Place>> {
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
