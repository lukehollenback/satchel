import type { Context } from "../context.ts";
import { inChunks } from "./chunks.ts";
import { type AppliedLicense, getPackLicense, ownLicense } from "./group-heritage.ts";
import { listAssets, listFilesOf, type PackAsset, type PackFile } from "./regroup.ts";
import { revisionOf } from "./revision.ts";

/** An asset with everything that a split or a merge of it depends on. */
export interface WholeAsset {
  readonly asset: PackAsset;
  /** In its order, see `listFilesOf`. */
  readonly files: readonly PackFile[];
  readonly license: AppliedLicense;
  /**
   * Another one after each change of the asset's files, values, tags, status or license (spec
   * §5.4). A split and a merge name the one that the person saw.
   */
  readonly revision: string;
}

/** Loads these assets by id. One that is gone is left out. Read it in one transaction. */
export async function loadWholeAssets(
  ctx: Context,
  ids: readonly string[],
): Promise<ReadonlyMap<string, WholeAsset>> {
  const assets = await listAssets(ctx, ids);
  const files = Map.groupBy(await listFilesOf(ctx, ids), (file) => file.assetId);
  const tags = Map.groupBy(await listOwnTags(ctx, ids), (tag) => tag.asset_id);
  const packLicenses = new Map<string, AppliedLicense>();
  for (const { packId } of assets) {
    if (!packLicenses.has(packId)) packLicenses.set(packId, await getPackLicense(ctx, packId));
  }
  return new Map(
    assets.flatMap((asset): [string, WholeAsset][] => {
      const license = ownLicense(asset) ?? packLicenses.get(asset.packId);
      if (!license) return [];
      const members = files.get(asset.id) ?? [];
      const { name, kind, description, style, status, licenseId } = asset;
      const revision = revisionOf([
        [name, kind, description, style, status],
        [licenseId !== null, license.id, license.state, license.confirmedCopyId],
        [...asset.written]
          .map(([field, origin]) => [field, origin.source, origin.isDecided])
          .sort(),
        (tags.get(asset.id) ?? []).map((tag) => [tag.tag_id, tag.source]),
        members.map((file) => [file.id, file.frameIndex, file.form, file.isPrimary]),
      ]);
      return [[asset.id, { asset, files: members, license, revision }]];
    }),
  );
}

async function listOwnTags(ctx: Context, assetIds: readonly string[]) {
  const tags: { asset_id: string; tag_id: string; source: string }[] = [];
  for (const chunk of inChunks(assetIds)) {
    const rows = await ctx.db
      .selectFrom("asset_tags")
      .select(["asset_id", "tag_id", "source"])
      .where("asset_id", "in", chunk)
      .orderBy("asset_id")
      .orderBy("tag_id")
      .execute();
    tags.push(...rows);
  }
  return tags;
}
