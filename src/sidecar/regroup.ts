import { type Context, IMPORTER, withActor } from "../context.ts";
import { type AssetDraft, planAssets, toNewAsset } from "../plan-assets.ts";
import { insertAssets } from "../query/assets.ts";
import { dropProvenance, writeFields } from "../query/fields.ts";
import { carryLicense, carryStatus, isDecided } from "../query/group-heritage.ts";
import {
  absorbAsset,
  type FilePlace,
  type PackAsset,
  placeFiles,
  setPrimaryFile,
} from "../query/regroup.ts";
import { compareText } from "../rules/path-parts.ts";
import type { MatchedSidecar } from "./match.ts";
import { listWrittenValues, type PackContents } from "./pack-contents.ts";

/** A new group, and the asset it becomes. `existing` is null when that asset is a new one. */
interface Placement {
  readonly draft: AssetDraft;
  readonly assetId: string;
  readonly existing: PackAsset | null;
}

/**
 * Gives an imported pack the groups it would have if its sidecar had been there from the start
 * (AC-S2). Only assets whose files the sidecar groups or splits change, so the rest keep what a
 * person or an agent did to them. Every group in `matched` must be under one license (AC-S10), and
 * none may have a file of an asset that a person split or merged (AC-S16).
 * Returns a warning for everything that somebody wrote and that no longer holds for its files.
 */
export async function regroup(
  ctx: Context,
  pack: { readonly packId: string; readonly firstName: string },
  contents: PackContents,
  matched: MatchedSidecar,
): Promise<readonly string[]> {
  if (matched.groups.length === 0) return [];
  const { packId, firstName } = pack;
  // A changed asset starts over with what the importer derives, and the entries are written after.
  const importer = withActor(ctx, IMPORTER);
  const changes = findChanges(contents, firstName, matched);
  const placements = await chooseAssets(importer, packId, changes, contents);
  // Read before anything moves, because absorbing an asset moves its tags.
  const writtenValues = await listWrittenValues(ctx, packId);

  const places: FilePlace[] = [];
  const placementOf = new Map<string, Placement>();
  for (const placement of placements) {
    const { draft, assetId } = placement;
    for (const { path, frameIndex, form } of draft.group.members) {
      const file = contents.fileAt(path);
      placementOf.set(path, placement);
      const isInPlace =
        file.assetId === assetId && file.frameIndex === frameIndex && file.form === form;
      if (!isInPlace) places.push({ id: file.id, assetId, frameIndex, form });
    }
  }
  await placeFiles(ctx, places);

  const warnings: string[] = [];
  for (const placement of placements) {
    await continueAsset(importer, placement, contents);
    if (isSameAsset(placement, contents)) continue;
    warnings.push(...(await carryHeritage(importer, placement, contents)));
  }
  const kept = new Set(placements.map((placement) => placement.existing));
  for (const asset of contents.assetsOf(changes.flatMap(memberPaths))) {
    const files = contents.filesIn(asset);
    const main = files[0]?.path ?? "";
    const heir = kept.has(asset)
      ? placements.find((placement) => placement.existing === asset)
      : placementOf.get(main);
    if (!heir) continue;
    const members = new Set(memberPaths(heir.draft));
    const isCovered = files.every((file) => members.has(file.path));
    const values = writtenValues(asset);
    // Only what a person decided moves on from an asset that is absorbed.
    const lost = kept.has(asset) ? [] : await absorbAsset(ctx, asset.id, heir.assetId);
    const affected = values.filter(
      ({ field, isDecided: isPersonal }) =>
        !isCovered || lost.includes(field) || (!kept.has(asset) && !isPersonal),
    );
    if (affected.length === 0) continue;
    const fields = [...new Set(affected.map((value) => value.field))].join(", ");
    warnings.push(
      `The ${fields} of "${main}" may not fit all of its files, because the sidecar regrouped them.`,
    );
  }
  return warnings;
}

const memberPaths = (draft: AssetDraft): readonly string[] =>
  draft.group.members.map((member) => member.path);

const groupKey = (draft: AssetDraft): string => [...memberPaths(draft)].sort().join("\0");

/** True when an existing asset keeps exactly the files it had. */
function isSameAsset({ draft, existing }: Placement, contents: PackContents): boolean {
  if (!existing) return false;
  const after = new Set(memberPaths(draft));
  const before = contents.filesIn(existing);
  return before.length === after.size && before.every((file) => after.has(file.path));
}

/**
 * The sidecar's own groups first, then the automatic ones that come out different because of them,
 * and then whatever else the files around them belong to. So each asset that loses a file has a
 * draft for all of its files, also when an earlier sidecar had made it.
 */
function findChanges(
  contents: PackContents,
  firstName: string,
  matched: MatchedSidecar,
): readonly AssetDraft[] {
  const automatic = new Set(planByLicense(contents, firstName, []).map(groupKey));
  const named = new Set(matched.groups.flatMap((entry) => entry.files));
  const drafts = planByLicense(contents, firstName, matched.groups);
  const changes = new Set([
    ...drafts.filter((draft) => named.has(draft.group.primary)),
    ...drafts.filter((draft) => !automatic.has(groupKey(draft))),
  ]);
  const draftOf = new Map(
    drafts.flatMap((draft) => memberPaths(draft).map((path) => [path, draft] as const)),
  );
  // A set also visits what is added to it during the loop.
  for (const draft of changes) {
    for (const asset of contents.assetsOf(memberPaths(draft))) {
      for (const { path } of contents.filesIn(asset)) {
        const other = draftOf.get(path);
        if (other) changes.add(other);
      }
    }
  }
  return [...changes];
}

/**
 * Plans the files of each license on their own, so no rule can group across licenses either. What a
 * person split or merged is left out, so that no group can take a file from it (AC-S16).
 */
function planByLicense(
  contents: PackContents,
  firstName: string,
  groups: MatchedSidecar["groups"],
): readonly AssetDraft[] {
  const licenseAt = (path: string) => contents.licenseOf(contents.assetOf(path)).id;
  const groupsByLicense = Map.groupBy(groups, (group) => licenseAt(group.files[0] ?? ""));
  const free = contents.files.filter((file) => !contents.assetOf(file.path).isGroupedByPerson);
  return [...Map.groupBy(free, (file) => licenseAt(file.path))].flatMap(([license, files]) =>
    planAssets(files, firstName, { groups: groupsByLicense.get(license) ?? [] }),
  );
}

/** Says which asset each new group becomes, and makes the new ones. */
async function chooseAssets(
  importer: Context,
  packId: string,
  drafts: readonly AssetDraft[],
  contents: PackContents,
): Promise<readonly Placement[]> {
  const existing = findHeirs(drafts, memberPaths, {
    assetAt: (path) => contents.assetOf(path),
    isMainFile: (path) => contents.fileAt(path).isPrimary,
  });
  const added = drafts.filter((draft) => !existing.has(draft));
  const ids = await insertAssets(importer, packId, added.map(toNewAsset), contents.fileIds);
  const addedIds = new Map(added.map((draft, index) => [draft, ids[index] ?? ""]));
  return drafts.map((draft) => {
    const asset = existing.get(draft) ?? null;
    return { draft, existing: asset, assetId: asset?.id ?? addedIds.get(draft) ?? "" };
  });
}

/** Which asset a file is in, and whether it is the main file of that. */
interface CurrentAssets<A> {
  readonly assetAt: (path: string) => A;
  readonly isMainFile: (path: string) => boolean;
}

/**
 * Finds the asset that each new group becomes: the existing one that holds its first file (spec
 * §6.3). When several groups come out of one asset, the one with most of its files does. On a tie
 * it is the one with its main file, or else the one whose first path sorts first. The others are
 * new, and are not in the result.
 */
export function findHeirs<G, A>(
  groups: readonly G[],
  pathsOf: (group: G) => readonly string[],
  { assetAt, isMainFile }: CurrentAssets<A>,
): ReadonlyMap<G, A> {
  const best = new Map<A, Part<G>>();
  for (const group of groups) {
    const paths = pathsOf(group);
    const [first] = paths;
    if (first === undefined) continue;
    const asset = assetAt(first);
    const own = paths.filter((path) => assetAt(path) === asset).sort(compareText);
    const part = {
      group,
      size: own.length,
      hasMainFile: own.some(isMainFile),
      firstPath: own[0] ?? "",
    };
    const rival = best.get(asset);
    if (!rival || isLargerPart(part, rival)) best.set(asset, part);
  }
  return new Map([...best].map(([asset, { group }]) => [group, asset]));
}

/** The files of one asset that end up in one group. */
interface Part<G> {
  readonly group: G;
  readonly size: number;
  readonly hasMainFile: boolean;
  readonly firstPath: string;
}

function isLargerPart(a: Omit<Part<unknown>, "group">, b: Omit<Part<unknown>, "group">): boolean {
  if (a.size !== b.size) return a.size > b.size;
  if (a.hasMainFile !== b.hasMainFile) return a.hasMainFile;
  return compareText(a.firstPath, b.firstPath) < 0;
}

/**
 * Gives an existing asset the main file of its new group. If its files changed, what the importer
 * had derived is derived again. Everything that anybody else wrote stays.
 */
async function continueAsset(
  importer: Context,
  placement: Placement,
  contents: PackContents,
): Promise<void> {
  const { draft, existing } = placement;
  if (!existing) return;
  const main = contents.fileAt(draft.group.primary);
  const shown = contents.filesIn(existing).find((file) => file.isPrimary);
  const isChosen = isDecided(existing, "primary_file");
  const isChosenHere = isChosen && shown && memberPaths(draft).includes(shown.path);
  if (!isChosenHere && shown?.id !== main.id) {
    await setPrimaryFile(importer, existing.id, main.id);
  }
  if (isChosen && !isChosenHere) {
    await dropProvenance(importer, "asset", existing.id, "primary_file");
  }
  if (isSameAsset(placement, contents)) return;
  const derived = Object.entries({ name: draft.name, kind: draft.kind }).filter(
    ([field]) => !existing.written.has(field),
  );
  if (derived.length > 0) {
    await writeFields(importer, "asset", existing.id, Object.fromEntries(derived));
  }
}

/**
 * Gives a group the status and the license that its files had. Returns a warning for each that a
 * person has to look at again.
 */
async function carryHeritage(
  importer: Context,
  { draft, assetId, existing }: Placement,
  contents: PackContents,
): Promise<readonly string[]> {
  const [first] = memberPaths(draft);
  const heir = { assetId, origins: contents.assetsOf(memberPaths(draft)) };
  const status = { current: existing?.status ?? draft.status, derived: draft.status };
  const pack = { id: contents.packId, license: contents.packLicense };
  const warnings: string[] = [];
  if (await carryStatus(importer, heir, status)) {
    warnings.push(
      `The asset of "${first}" must be reviewed again, because the sidecar added files to it.`,
    );
  }
  if (await carryLicense(importer, heir, existing, pack)) {
    warnings.push(
      `The license of "${first}" must be confirmed again, because the sidecar added files to its asset.`,
    );
  }
  return warnings;
}
