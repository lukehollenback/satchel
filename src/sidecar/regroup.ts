import { type Context, IMPORTER, withActor } from "../context.ts";
import { type AssetDraft, planAssets, toNewAsset } from "../plan-assets.ts";
import { insertAssets } from "../query/assets.ts";
import { copyProvenance, markAccepted, writeFields } from "../query/fields.ts";
import { type LicenseState, setAssetLicense } from "../query/licenses.ts";
import { lowestStatus, type PackStatus } from "../query/packs.ts";
import {
  absorbAsset,
  type FilePlace,
  type PackAsset,
  placeFiles,
  setAssetStatus,
  setPrimaryFile,
} from "../query/regroup.ts";
import { compareText } from "../rules/path-parts.ts";
import type { MatchedSidecar } from "./match.ts";
import { isDecided, listWrittenValues, ownLicense, type PackContents } from "./pack-contents.ts";

const LICENSE_STATES: readonly LicenseState[] = ["unknown", "proposed", "confirmed"];

/** A new group, and the asset it becomes. `existing` is null when that asset is a new one. */
interface Placement {
  readonly draft: AssetDraft;
  readonly assetId: string;
  readonly existing: PackAsset | null;
}

/**
 * Gives an imported pack the groups it would have if its sidecar had been there from the start
 * (AC-S2). Only assets whose files the sidecar groups or splits change, so the rest keep what a
 * person or an agent did to them. Every group in `matched` must be under one license (AC-S10).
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
    warnings.push(...(await carryStatus(importer, placement, contents)));
    warnings.push(...(await carryLicense(importer, placement, contents)));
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
      `The ${fields} that an agent or a person wrote for "${main}" no longer covers all of the asset's files, because the sidecar regrouped them.`,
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

/** Plans the files of each license on their own, so no rule can group across licenses either. */
function planByLicense(
  contents: PackContents,
  firstName: string,
  groups: MatchedSidecar["groups"],
): readonly AssetDraft[] {
  const licenseAt = (path: string) => contents.licenseOf(contents.assetOf(path)).id;
  const groupsByLicense = Map.groupBy(groups, (group) => licenseAt(group.files[0] ?? ""));
  return [...Map.groupBy(contents.files, (file) => licenseAt(file.path))].flatMap(
    ([license, files]) =>
      planAssets(files, firstName, { groups: groupsByLicense.get(license) ?? [] }),
  );
}

/**
 * Says which asset each new group becomes: the existing one that holds its first file (spec §6.3).
 * When several groups come out of one asset, the one with most of its files does. On a tie it is
 * the one with its main file, or else the one whose first path sorts first. The others are new.
 */
async function chooseAssets(
  importer: Context,
  packId: string,
  drafts: readonly AssetDraft[],
  contents: PackContents,
): Promise<readonly Placement[]> {
  const best = new Map<PackAsset, Part>();
  for (const draft of drafts) {
    const [asset] = contents.assetsOf(memberPaths(draft));
    if (!asset) continue;
    const part = partOf(asset, draft, contents);
    const rival = best.get(asset);
    if (!rival || isLargerPart(part, rival)) best.set(asset, part);
  }
  const existing = new Map([...best].map(([asset, { draft }]) => [draft, asset]));
  const added = drafts.filter((draft) => !existing.has(draft));
  const ids = await insertAssets(importer, packId, added.map(toNewAsset), contents.fileIds);
  const addedIds = new Map(added.map((draft, index) => [draft, ids[index] ?? ""]));
  return drafts.map((draft) => {
    const asset = existing.get(draft) ?? null;
    return { draft, existing: asset, assetId: asset?.id ?? addedIds.get(draft) ?? "" };
  });
}

/** The files of one asset that end up in one group. */
interface Part {
  readonly draft: AssetDraft;
  readonly size: number;
  readonly hasMainFile: boolean;
  readonly firstPath: string;
}

function partOf(asset: PackAsset, draft: AssetDraft, contents: PackContents): Part {
  const files = memberPaths(draft)
    .map((path) => contents.fileAt(path))
    .filter((file) => file.assetId === asset.id);
  const [firstPath = ""] = files.map((file) => file.path).sort(compareText);
  return {
    draft,
    size: files.length,
    hasMainFile: files.some((file) => file.isPrimary),
    firstPath,
  };
}

function isLargerPart(a: Part, b: Part): boolean {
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
  if (!main.isPrimary || main.assetId !== existing.id) {
    await setPrimaryFile(importer, existing.id, main.id);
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
 * Gives a group the lowest status among the assets that its files came from (spec §6.3), so that
 * no file counts as analyzed or reviewed because of another one.
 */
async function carryStatus(
  importer: Context,
  { draft, assetId, existing }: Placement,
  contents: PackContents,
): Promise<readonly string[]> {
  const origins = contents.assetsOf(memberPaths(draft));
  const { status, from } = combineStatus(origins, draft.status);
  const current = existing?.status ?? draft.status;
  if (status !== current) await setAssetStatus(importer, [assetId], status);
  if (from && from !== existing && (status !== current || from.written.has("status"))) {
    const owner = { entity: "asset", id: from.id } as const;
    await copyProvenance(importer, owner, assetId, "status");
  }
  if (status === "reviewed" || !origins.some((origin) => origin.status === "reviewed")) return [];
  return [
    `The asset of "${memberPaths(draft)[0]}" must be reviewed again, because the sidecar put files into it that nobody reviewed.`,
  ];
}

/** `from` is the asset that the status came from, or null when the importer derived it. */
function combineStatus(
  origins: readonly PackAsset[],
  derived: PackStatus,
): { readonly status: PackStatus; readonly from: PackAsset | null } {
  if (!origins.some((origin) => origin.written.has("status"))) {
    return { status: derived, from: null };
  }
  const status = lowestStatus(origins.map((origin) => origin.status));
  const sources = origins.filter((origin) => origin.status === status);
  // A group is only protected as a person's work when all of it is.
  const from = sources.find((origin) => !isDecided(origin, "status")) ?? sources[0] ?? null;
  return { status, from };
}

/**
 * Lets the license of files follow them into their new asset. All of them are under the same one,
 * and its state is the lowest among them, because nobody confirmed it for the others (AC-S11). It
 * is stored on the asset when any of them had it there, since the pack's own can change later.
 */
async function carryLicense(
  importer: Context,
  { draft, assetId, existing }: Placement,
  contents: PackContents,
): Promise<readonly string[]> {
  const origins = contents.assetsOf(memberPaths(draft));
  const first = origins.find((origin) => ownLicense(origin) !== null);
  if (!first?.licenseId) return [];
  const states = origins.map((origin) => contents.licenseOf(origin).state);
  const state = LICENSE_STATES.find((candidate) => states.includes(candidate)) ?? "unknown";
  // A person's choice stays protected, also when the state it had is gone.
  const decided = origins.find((origin) => contents.licenseOf(origin).isDecided);
  const confirmed = origins.find((origin) => contents.licenseOf(origin).state === "confirmed");
  const source = decided ?? confirmed ?? first;
  // The record of who confirmed it comes from the same place as the copy that they saw.
  const copyId = state === "confirmed" ? contents.licenseOf(source).confirmedCopyId : null;
  if (
    existing?.licenseId !== first.licenseId ||
    existing.licenseState !== state ||
    existing.confirmedCopyId !== copyId
  ) {
    await setAssetLicense(importer, assetId, first.licenseId, state, copyId);
  }
  const owner = ownLicense(source)
    ? ({ entity: "asset", id: source.id } as const)
    : ({ entity: "pack", id: contents.packId } as const);
  if (owner.id !== assetId) await copyProvenance(importer, owner, assetId, "license");
  if (state === "confirmed" || !confirmed) return [];
  // Only a person can confirm a license, so it was accepted even if the record does not say so.
  if (!decided) await markAccepted(importer, assetId, "license");
  return [
    `The license of "${memberPaths(draft)[0]}" must be confirmed again, because the sidecar put files into its asset for which nobody confirmed it.`,
  ];
}
