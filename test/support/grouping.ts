import type { Context } from "../../src/context.ts";
import { getAsset } from "../../src/query/asset-details.ts";
import { type MergeResult, mergeAssets, splitAsset } from "../../src/query/grouping-decisions.ts";

/** What a page knows about an asset right after it was opened. */
export async function shownAsset(ctx: Context, assetId: string) {
  return { assetId, revision: (await getAsset(ctx, assetId)).revision };
}

/** Splits files off by their paths, right after the page was opened. Gives the new asset's id. */
export async function splitShown(
  ctx: Context,
  assetId: string,
  paths: readonly string[],
  name = "Part",
): Promise<string> {
  const { revision, files } = await getAsset(ctx, assetId);
  const fileIds = paths.map((path) => {
    const file = files.find((candidate) => candidate.path === path);
    if (!file) throw new Error(`The asset has no file "${path}".`);
    return file.id;
  });
  return (await splitAsset(ctx, { assetId, revision, fileIds, name })).id;
}

/** Merges the others into the first one, right after the page was opened. */
export async function mergeShown(
  ctx: Context,
  assetId: string,
  otherIds: readonly string[],
): Promise<MergeResult> {
  const others = [];
  for (const id of otherIds) others.push(await shownAsset(ctx, id));
  return mergeAssets(ctx, { ...(await shownAsset(ctx, assetId)), others });
}
