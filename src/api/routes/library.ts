import type { Hono } from "hono";
import type { z } from "zod";

import { getAsset } from "../../query/asset-details.ts";
import { InvalidInputError } from "../../query/errors.ts";
import { foretellSplit, mergeAssets, splitAsset } from "../../query/grouping-decisions.ts";
import { getPack } from "../../query/pack-details.ts";
import { assertPackExists } from "../../query/packs.ts";
import {
  type AssetFilter,
  countFacets,
  listPackAssets,
  searchShelves,
} from "../../query/search.ts";
import { suggestTags } from "../../query/tags.ts";
import type { RouteOptions } from "../app.ts";
import {
  type AssetDetailsView,
  detailsQuerySchema,
  type FacetsView,
  facetsQuerySchema,
  foretellSplitRequestSchema,
  type Merged,
  mergeAssetsRequestSchema,
  type PackAssets,
  type PackDetailsView,
  packAssetsQuerySchema,
  type Remaining,
  type Shelves,
  type Split,
  shelvesQuerySchema,
  splitAssetRequestSchema,
  type TagsView,
  tagsQuerySchema,
} from "../contract.ts";
import { readBody, readId, readQuery } from "../requests.ts";

const DROPPED_SHOWN = 50;

export function addLibraryRoutes(api: Hono, { reading, writing, previews }: RouteOptions): void {
  api.get("/shelves", async (c) => {
    const { cursor, limit, perShelf, ...filter } = readQuery(c, shelvesQuerySchema);
    const page = { limit, perShelf, ...(cursor === undefined ? {} : { cursor }) };
    return c.json((await searchShelves(reading, toFilter(filter), page)) satisfies Shelves);
  });

  api.get("/facets", async (c) => {
    const filter = toFilter(readQuery(c, facetsQuerySchema));
    return c.json((await countFacets(reading, filter)) satisfies FacetsView);
  });

  api.get("/tags", async (c) => {
    const { query } = readQuery(c, tagsQuerySchema);
    return c.json({ items: await suggestTags(reading, query) } satisfies TagsView);
  });

  api.get("/packs/:id", async (c) => {
    const { policy } = readQuery(c, detailsQuerySchema);
    return c.json((await getPack(reading, readId(c), policy)) satisfies PackDetailsView);
  });

  api.get("/packs/:id/assets", async (c) => {
    const packId = readId(c);
    const { cursor, limit, ...filter } = readQuery(c, packAssetsQuerySchema);
    const page = { limit, ...(cursor === undefined ? {} : { cursor }) };
    // An empty list would say that the pack is there and has nothing that matches.
    await assertPackExists(reading, packId);
    const found = await listPackAssets(reading, { ...toFilter(filter), packId }, page);
    return c.json(found satisfies PackAssets);
  });

  api.get("/assets/:id", async (c) => {
    const { policy } = readQuery(c, detailsQuerySchema);
    const asset = await getAsset(reading, readId(c), policy);
    const wantsCapture = await previews.wantsCapture(asset.id);
    return c.json({ ...asset, wantsCapture } satisfies AssetDetailsView);
  });

  api.post("/assets/:id/split", async (c) => {
    const assetId = readId(c);
    const split = await readBody(c, splitAssetRequestSchema);
    return c.json((await splitAsset(writing, { assetId, ...split })) satisfies Split, 201);
  });

  // It changes nothing. The files are in the body, because there can be thousands.
  api.post("/assets/:id/split/foretold", async (c) => {
    const assetId = readId(c);
    const choice = await readBody(c, foretellSplitRequestSchema);
    return c.json((await foretellSplit(reading, { assetId, ...choice })) satisfies Remaining);
  });

  api.post("/assets/:id/merge", async (c) => {
    const assetId = readId(c);
    const merge = await readBody(c, mergeAssetsRequestSchema);
    const { dropped, ...rest } = await mergeAssets(writing, { assetId, ...merge });
    const shown = dropped.slice(0, DROPPED_SHOWN);
    const moreDropped = dropped.length - shown.length;
    return c.json({ dropped: shown, moreDropped, ...rest } satisfies Merged);
  });
}

/** The names in an address are in the singular, because each is given once for each value. */
function toFilter({
  query,
  kind,
  packId,
  collectionId,
  vendorId,
  licenseId,
  tag,
  tagMode,
  licenseState,
  status,
  policy: policyId,
  policyResult: result,
}: z.output<typeof facetsQuerySchema>): AssetFilter {
  if (policyId === undefined && result !== undefined) {
    throw new InvalidInputError("The result of a policy can only be chosen with a policy.");
  }
  return {
    ...(query === undefined ? {} : { query }),
    ...(kind === undefined ? {} : { kinds: kind }),
    ...(packId === undefined ? {} : { packIds: packId }),
    ...(collectionId === undefined ? {} : { collectionIds: collectionId }),
    ...(vendorId === undefined ? {} : { vendorIds: vendorId }),
    ...(licenseId === undefined ? {} : { licenseIds: licenseId }),
    ...(tag === undefined ? {} : { tags: tag }),
    ...(tagMode === undefined ? {} : { tagMode }),
    ...(licenseState === undefined ? {} : { licenseStates: licenseState }),
    ...(status === undefined ? {} : { statuses: status }),
    ...(policyId === undefined
      ? {}
      : { policy: { id: policyId, ...(result === undefined ? {} : { result }) } }),
  };
}
