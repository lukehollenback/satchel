import { type Context, IMPORTER, withActor } from "../context.ts";
import { type AssetDraft, planAssets, toNewAsset } from "../import/plan-assets.ts";
import { insertAssets } from "../query/assets.ts";
import { copyProvenance, writeFields } from "../query/fields.ts";
import { setAssetLicense } from "../query/licenses.ts";
import {
  absorbAsset,
  type FilePlace,
  listPackAssets,
  listPackFiles,
  type PackAsset,
  type PackFile,
  placeFiles,
  setAssetStatus,
  setPrimaryFile,
} from "../query/regroup.ts";
import type { MatchedSidecar } from "./match.ts";

/**
 * Gives an imported pack the groups it would have if its sidecar had been there from the start
 * (AC-S2). Only assets whose files the sidecar groups or splits change, so the rest keep what a
 * person or an agent did to them. Returns a warning for each decision of a person that was lost.
 */
export async function regroup(
  ctx: Context,
  pack: { readonly packId: string; readonly firstName: string },
  matched: MatchedSidecar,
): Promise<readonly string[]> {
  if (matched.groups.length === 0) return [];
  const { packId, firstName } = pack;
  const files = new PackFiles(await listPackFiles(ctx, packId));
  const assets = new Map((await listPackAssets(ctx, packId)).map((asset) => [asset.id, asset]));
  const changes = findChanges(files, firstName, matched);
  const owners = chooseOwners(changes, files);

  // A changed asset starts over with what the importer derives, and the entries are written after.
  const importer = withActor(ctx, IMPORTER);
  const added = changes.filter((draft) => !owners.has(draft));
  const addedIds = await insertAssets(importer, packId, added.map(toNewAsset), files.ids);
  const assetIds = new Map(owners);
  for (const [index, draft] of added.entries()) assetIds.set(draft, addedIds[index] ?? "");

  const places: FilePlace[] = [];
  const newAssetOf = new Map<string, string>();
  for (const [draft, assetId] of assetIds) {
    for (const { path, frameIndex, form } of draft.group.members) {
      const file = files.at(path);
      newAssetOf.set(file.id, assetId);
      const isInPlace =
        file.assetId === assetId && file.frameIndex === frameIndex && file.form === form;
      if (!isInPlace) places.push({ id: file.id, assetId, frameIndex, form });
    }
  }
  await placeFiles(ctx, places);

  const warnings: string[] = [];
  for (const [draft, assetId] of assetIds) {
    const owned = owners.has(draft) ? assets.get(assetId) : undefined;
    if (owned) await restartAsset(importer, owned, draft, files);
    warnings.push(...(await carryLicense(ctx, assetId, draft, files, assets)));
  }
  const kept = new Set(owners.values());
  for (const assetId of new Set(changes.flatMap((draft) => files.assetsOf(draft)))) {
    if (kept.has(assetId)) continue;
    const [first] = files.inAsset(assetId);
    if (!first) continue;
    const lost = await absorbAsset(ctx, assetId, newAssetOf.get(first.id) ?? "");
    if (lost.length > 0) warnings.push(lossWarning(lost.join(", "), first.path));
  }
  return warnings;
}

/** A pack's files before anything moves. */
class PackFiles {
  readonly all: readonly PackFile[];
  /** The ids by path. */
  readonly ids: ReadonlyMap<string, string>;
  readonly #byPath: ReadonlyMap<string, PackFile>;
  readonly #byAsset: ReadonlyMap<string, readonly PackFile[]>;

  constructor(all: readonly PackFile[]) {
    this.all = all;
    this.ids = new Map(all.map((file) => [file.path, file.id]));
    this.#byPath = new Map(all.map((file) => [file.path, file]));
    this.#byAsset = Map.groupBy(all, (file) => file.assetId);
  }

  at(path: string): PackFile {
    const file = this.#byPath.get(path);
    if (!file) throw new Error(`The file "${path}" is missing from the pack.`);
    return file;
  }

  inAsset(assetId: string): readonly PackFile[] {
    return this.#byAsset.get(assetId) ?? [];
  }

  /** The assets that a draft's files are in, that of its first file first. */
  assetsOf(draft: AssetDraft): readonly string[] {
    return [...new Set(memberPaths(draft).map((path) => this.at(path).assetId))];
  }
}

const memberPaths = (draft: AssetDraft): readonly string[] =>
  draft.group.members.map((member) => member.path);

const groupKey = (draft: AssetDraft): string => [...memberPaths(draft)].sort().join("\0");

const lossWarning = (what: string, path: string): string =>
  `A person's ${what} for "${path}" could not be kept, because the sidecar put that file into a group.`;

/**
 * The sidecar's own groups first, then the automatic ones that come out different because of them,
 * and then whatever else the files around them belong to. So each asset that loses a file has a
 * draft for all of its files, also when an earlier sidecar had made it.
 */
function findChanges(
  files: PackFiles,
  firstName: string,
  matched: MatchedSidecar,
): readonly AssetDraft[] {
  const automatic = new Set(planAssets(files.all, firstName).map(groupKey));
  const named = new Set(matched.groups.flatMap((entry) => entry.files));
  const drafts = planAssets(files.all, firstName, matched);
  const changes = new Set([
    ...drafts.filter((draft) => named.has(draft.group.primary)),
    ...drafts.filter((draft) => !automatic.has(groupKey(draft))),
  ]);
  const draftOf = new Map(
    drafts.flatMap((draft) => memberPaths(draft).map((path) => [path, draft] as const)),
  );
  // A set also visits what is added to it during the loop.
  for (const draft of changes) {
    for (const assetId of files.assetsOf(draft)) {
      for (const { path } of files.inAsset(assetId)) {
        const other = draftOf.get(path);
        if (other) changes.add(other);
      }
    }
  }
  return [...changes];
}

/**
 * Says which existing asset each new group continues: the one that holds its first file (spec
 * §6.3). When several groups come out of one asset, the one with most of its files does.
 */
function chooseOwners(
  drafts: readonly AssetDraft[],
  files: PackFiles,
): ReadonlyMap<AssetDraft, string> {
  const best = new Map<string, { readonly draft: AssetDraft; readonly shared: number }>();
  for (const draft of drafts) {
    const [assetId = ""] = files.assetsOf(draft);
    const shared = memberPaths(draft).filter((path) => files.at(path).assetId === assetId).length;
    if (shared > (best.get(assetId)?.shared ?? 0)) best.set(assetId, { draft, shared });
  }
  return new Map([...best].map(([assetId, { draft }]) => [draft, assetId]));
}

/** Gives an existing asset the main file of its new group, and first values if its files changed. */
async function restartAsset(
  importer: Context,
  asset: PackAsset,
  draft: AssetDraft,
  files: PackFiles,
): Promise<void> {
  const before = files.inAsset(asset.id);
  const primary = files.at(draft.group.primary);
  if (!primary.isPrimary || primary.assetId !== asset.id) {
    await setPrimaryFile(importer, asset.id, primary.id);
  }
  const after = new Set(memberPaths(draft));
  if (before.length === after.size && before.every((file) => after.has(file.path))) return;
  await writeFields(importer, "asset", asset.id, { name: draft.name, kind: draft.kind });
  // Any other status came from an agent or a person, and it never goes down.
  const isFirstStatus = asset.status === "imported" || asset.status === "ignored";
  if (isFirstStatus && asset.status !== draft.status && !asset.decided.has("status")) {
    await setAssetStatus(importer, [asset.id], draft.status);
  }
}

/**
 * Lets an asset's own license follow its files into a new asset. A confirmed license only stays
 * confirmed when it was confirmed for every file of the group, or else a sidecar could bring files
 * under a license that no person ever confirmed for them (AC-S4).
 */
async function carryLicense(
  ctx: Context,
  assetId: string,
  draft: AssetDraft,
  files: PackFiles,
  assets: ReadonlyMap<string, PackAsset>,
): Promise<readonly string[]> {
  const origins = files.assetsOf(draft).flatMap((id) => assets.get(id) ?? []);
  const source = origins[0];
  if (!source) return [];
  const { licenseId, licenseState } = source;
  const warnings: string[] = [];
  if (licenseId !== null) {
    const isForAll = origins.every(
      (origin) => origin.licenseId === licenseId && origin.licenseState === "confirmed",
    );
    const state = isForAll ? "confirmed" : "proposed";
    if (source.id !== assetId || (licenseState === "confirmed" && !isForAll)) {
      await setAssetLicense(ctx, assetId, licenseId, state);
    }
    if (source.id !== assetId) await copyProvenance(ctx, source.id, assetId, "license");
    if (licenseState === "confirmed" && !isForAll) {
      warnings.push(
        `The license for "${memberPaths(draft)[0]}" must be confirmed again, because the sidecar put other files into its group.`,
      );
    }
  }
  for (const origin of origins) {
    const isDecided = origin.licenseState === "confirmed" || origin.decided.has("license");
    if (!isDecided || origin.licenseId === licenseId) continue;
    const path = memberPaths(draft).find((member) => files.at(member).assetId === origin.id);
    warnings.push(lossWarning("license", path ?? ""));
  }
  return warnings;
}
