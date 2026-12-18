import { type RawBuilder, sql } from "kysely";

import type { Context } from "../context.ts";
import type { AssetKind } from "../rules/kinds.ts";
import { choosePreviewFile, isPixelArt } from "../rules/previews.ts";
import { naturalSortKey, wordRuns } from "../rules/search-words.ts";
import { foldName } from "../rules/words.ts";
import { inChunks } from "./chunks.ts";
import {
  comparePlaces,
  decodeCursor,
  encodeCursor,
  listKey,
  type Page,
  type SortOrder,
  type SortPlace,
} from "./cursors.ts";
import type { LicenseState } from "./licenses.ts";
import type { PackStatus } from "./packs.ts";

/** What to show. Each part that is left out or empty allows everything, except for `statuses`. */
export interface AssetFilter {
  /** Plain text. Every word of it has to be there, and the last one may be unfinished. */
  readonly query?: string;
  readonly kinds?: readonly AssetKind[];
  readonly packId?: string;
  readonly collectionId?: string;
  /** Names of tags. An asset also has the tags of its pack. */
  readonly tags?: readonly string[];
  /** Whether an asset needs all of the tags, which is the default, or any of them. */
  readonly tagMode?: "all" | "any";
  readonly licenseStates?: readonly LicenseState[];
  /** Without it, every status but `ignored` is shown. */
  readonly statuses?: readonly PackStatus[];
}

export interface AssetCard {
  readonly id: string;
  readonly packId: string;
  readonly name: string;
  readonly kind: AssetKind;
  /** The primary file, relative to the pack. */
  readonly path: string;
  /** The size of the primary file, or else of the file that the preview is made from. */
  readonly width: number | null;
  readonly height: number | null;
  readonly isPixelArt: boolean;
  /** The sha256 of the file that a preview is made from, or null when no file can give one. */
  readonly previewKey: string | null;
  /** That of the license that applies, the asset's own or its pack's. */
  readonly licenseState: LicenseState;
  /** True when an agent chose the name and no person has accepted it. */
  readonly isAgentNamed: boolean;
}

/** A pack with its first matching assets, in the order in which `listPackAssets` gives them all. */
export interface Shelf {
  readonly packId: string;
  readonly name: string;
  readonly vendor: string | null;
  readonly licenseId: string | null;
  readonly licenseName: string | null;
  readonly licenseState: LicenseState;
  /** How many assets of the pack match. */
  readonly total: number;
  readonly assets: readonly AssetCard[];
}

export interface FacetCount<T> {
  readonly value: T;
  readonly count: number;
}

/**
 * How many assets match. Each list of choices is counted as if the filter did not have that part,
 * so that a person sees what another choice would give. Choices without a match are left out.
 */
export interface Facets {
  readonly total: number;
  readonly packs: number;
  readonly kinds: readonly FacetCount<AssetKind>[];
  readonly licenseStates: readonly FacetCount<LicenseState>[];
  readonly collections: readonly (FacetCount<string> & { readonly name: string })[];
}

/** A match in the name says more than one in a path. In the order of the columns of `assets_fts`. */
const RANK = sql<number>`bm25(assets_fts, 10, 5, 2, 3, 1)`;

/**
 * A query with more matches than this is answered in the order of names. Ranking reads each match,
 * and a word that so many assets have, such as `png`, says nothing about which one is better.
 */
export const MAX_RANKED = 100_000;

export interface SearchOptions {
  readonly maxRanked?: number;
}

/** The packs with a match, each with its first matching assets and how many there are. */
export async function searchShelves(
  ctx: Context,
  filter: AssetFilter,
  page: { readonly cursor?: string; readonly limit: number; readonly perShelf: number },
  { maxRanked = MAX_RANKED }: SearchOptions = {},
): Promise<Page<Shelf>> {
  const key = keyOf("shelves", filter);
  const from = page.cursor === undefined ? null : decodeCursor(key, page.cursor);
  const after = from?.place ?? null;
  const search = await openSearch(ctx, filter, maxRanked, from?.order);
  const matches = new Map((await countByPack(ctx, search)).map((row) => [row.packId, row]));
  const packs = await ctx.db.selectFrom("packs").select(["id", "name"]).execute();
  const places = packs
    .flatMap(({ id, name }): SortPlace[] => {
      const match = matches.get(id);
      return match ? [{ rank: match.rank, nameKey: naturalSortKey(name), id }] : [];
    })
    .sort(comparePlaces);
  const start = after === null ? 0 : places.findIndex((place) => comparePlaces(place, after) > 0);
  const shown = start === -1 ? [] : places.slice(start, start + page.limit);
  const last = shown.at(-1);
  const hasMore = last !== undefined && last !== places.at(-1);

  const packIds = shown.map((place) => place.id);
  const details = await describePacks(ctx, packIds);
  const found = await findAssets(ctx, search, packIds, page.perShelf, null);
  const cards = Map.groupBy(await loadCards(ctx, found), (card) => card.packId);
  return {
    items: packIds.flatMap((id) => {
      const pack = details.get(id);
      const total = matches.get(id)?.total ?? 0;
      return pack ? [{ ...pack, total, assets: cards.get(id) ?? [] }] : [];
    }),
    nextCursor: hasMore ? encodeCursor(key, { order: orderOf(search), place: last }) : null,
  };
}

/** The assets of one pack that match: the best first when there is a query, otherwise by name. */
export async function listPackAssets(
  ctx: Context,
  filter: AssetFilter & { readonly packId: string },
  page: { readonly cursor?: string; readonly limit: number },
  { maxRanked = MAX_RANKED }: SearchOptions = {},
): Promise<Page<AssetCard>> {
  const key = keyOf("assets", filter);
  const from = page.cursor === undefined ? null : decodeCursor(key, page.cursor);
  const search = await openSearch(ctx, filter, maxRanked, from?.order);
  const found = await findAssets(ctx, search, [filter.packId], page.limit + 1, from?.place ?? null);
  const shown = found.slice(0, page.limit);
  const last = shown.at(-1);
  return {
    items: await loadCards(ctx, shown),
    nextCursor:
      last && found.length > shown.length
        ? encodeCursor(key, { order: orderOf(search), place: last })
        : null,
  };
}

export async function countFacets(ctx: Context, filter: AssetFilter): Promise<Facets> {
  const { kinds, licenseStates, collectionId, ...common } = filter;
  // Nothing is sorted here, so no match has to be ranked.
  const search = await openSearch(ctx, common, 0);
  // One pass gives a few numbers for each pack, from which every list is added up.
  const { rows } = await sql<{
    pack_id: string;
    kind: AssetKind;
    license_state: LicenseState;
    count: number;
  }>`
    SELECT pack_id, kind, license_state, count(*) AS count FROM asset_search AS s
    WHERE ${matchesSearch(search)} GROUP BY pack_id, kind, license_state
  `.execute(ctx.db);
  const packs = await ctx.db
    .selectFrom("packs")
    .innerJoin("collections", "collections.id", "packs.collection_id")
    .select(["packs.id", "collections.id as collectionId", "collections.name"])
    .execute();
  const collections = new Map(packs.map((pack) => [pack.id, pack]));

  const kindCounts = new Map<AssetKind, number>();
  const stateCounts = new Map<LicenseState, number>();
  const collectionCounts = new Map<string, number>();
  const packIds = new Set<string>();
  let total = 0;
  for (const { pack_id, kind, license_state, count } of rows) {
    const collection = collections.get(pack_id)?.collectionId;
    const isKind = !kinds?.length || kinds.includes(kind);
    const isState = !licenseStates?.length || licenseStates.includes(license_state);
    const isCollection = collectionId === undefined || collection === collectionId;
    if (isState && isCollection) add(kindCounts, kind, count);
    if (isKind && isCollection) add(stateCounts, license_state, count);
    if (isKind && isState && collection !== undefined) add(collectionCounts, collection, count);
    if (isKind && isState && isCollection) {
      total += count;
      packIds.add(pack_id);
    }
  }
  const names = new Map(packs.map((pack) => [pack.collectionId, pack.name]));
  return {
    total,
    packs: packIds.size,
    kinds: toFacet(kindCounts),
    licenseStates: toFacet(stateCounts),
    collections: toFacet(collectionCounts).map((row) => ({
      ...row,
      name: names.get(row.value) ?? "",
    })),
  };
}

function add<T>(counts: Map<T, number>, value: T, count: number): void {
  counts.set(value, (counts.get(value) ?? 0) + count);
}

/** The most frequent choice first. Equal ones keep a fixed order. */
function toFacet<T extends string>(counts: ReadonlyMap<T, number>): FacetCount<T>[] {
  return [...counts]
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) => b.count - a.count || (a.value < b.value ? -1 : 1));
}

/** A filter with what had to be looked up for it. */
interface Search {
  readonly filter: AssetFilter;
  /** The query as FTS5 reads it, or null when it has no words. */
  readonly match: string | null;
  /** Whether matches are sorted by how good they are, and not by name. */
  readonly isRanked: boolean;
  /** An asset needs one tag out of each group. */
  readonly tagGroups: readonly (readonly string[])[];
}

/**
 * Looks up what a filter needs. A list that goes on keeps its `order`, also when an import has
 * changed the number of matches since, or it would repeat some items and skip others.
 */
async function openSearch(
  ctx: Context,
  filter: AssetFilter,
  maxRanked: number,
  order?: SortOrder,
): Promise<Search> {
  const match = toMatch(filter.query ?? "");
  const isRanked = async (): Promise<boolean> => {
    if (order !== undefined) return order === "rank";
    return match !== null && maxRanked > 0 && !(await hasMoreMatches(ctx, match, maxRanked));
  };
  return {
    filter,
    match,
    isRanked: await isRanked(),
    tagGroups: await findTagGroups(ctx, filter),
  };
}

const orderOf = ({ isRanked }: Search): SortOrder => (isRanked ? "rank" : "name");

/** The same for two filters that find the same assets, however they are written. */
function keyOf(list: "shelves" | "assets", filter: AssetFilter): string {
  const { query = "", kinds, packId, collectionId, tags = [], tagMode, licenseStates } = filter;
  const sorted = (values: readonly string[] = []): readonly string[] => [...new Set(values)].sort();
  const tagNames = sorted(tags.map(foldName));
  return listKey([
    list,
    toMatch(query),
    sorted(kinds),
    packId ?? null,
    collectionId ?? null,
    tagNames,
    tagNames.length > 1 && tagMode === "any",
    sorted(licenseStates),
    sorted(filter.statuses),
  ]);
}

/**
 * Writes the words of a query as FTS5 expects them. Each is quoted and holds only letters and
 * digits, so nothing that a person types is read as an operator. A part such as `stonewall02` also
 * matches where a name has it as one word, because splitting it gives a word that no name has.
 */
function toMatch(query: string): string | null {
  const runs = wordRuns(query);
  if (runs.length === 0) return null;
  return runs
    .map(({ words, joined }, index) => {
      const star = index === runs.length - 1 ? "*" : "";
      const split = words.map((word, at) => `"${word}"${at === words.length - 1 ? star : ""}`);
      return joined === null ? split.join("") : `((${split.join(" AND ")}) OR "${joined}"${star})`;
    })
    .join(" AND ");
}

async function hasMoreMatches(ctx: Context, match: string, limit: number): Promise<boolean> {
  const { rows } = await sql`
    SELECT 1 FROM assets_fts WHERE assets_fts MATCH ${match} LIMIT 1 OFFSET ${limit}
  `.execute(ctx.db);
  return rows.length > 0;
}

/** Tags are named as a person reads them, and two that differ only in case or category are one. */
async function findTagGroups(
  ctx: Context,
  { tags = [], tagMode = "all" }: AssetFilter,
): Promise<readonly (readonly string[])[]> {
  if (tags.length === 0) return [];
  const rows = await ctx.db.selectFrom("tags").select(["id", "name"]).execute();
  const idsByName = Map.groupBy(rows, (row) => foldName(row.name));
  const groups = [...new Set(tags.map(foldName))].map((name) =>
    (idsByName.get(name) ?? []).map((row) => row.id),
  );
  return tagMode === "all" ? groups : [groups.flat()];
}

/**
 * The condition on a row `s` of `asset_search`, without the text. Tags are looked up for each row
 * when a statement reads only a few packs. One that reads the whole library collects the assets of
 * the tags first, which is faster for many rows and slower for few.
 */
function matchesFilter(
  { filter, tagGroups }: Search,
  scope: "few packs" | "library",
): RawBuilder<boolean> {
  const { kinds, licenseStates, statuses, packId, collectionId } = filter;
  const conditions: RawBuilder<unknown>[] = [
    statuses?.length
      ? sql`s.status IN (${sql.join(statuses)})`
      : sql`s.status <> ${sql.lit("ignored")}`,
  ];
  if (packId !== undefined) conditions.push(sql`s.pack_id = ${packId}`);
  if (kinds?.length) conditions.push(sql`s.kind IN (${sql.join(kinds)})`);
  if (licenseStates?.length) {
    conditions.push(sql`s.license_state IN (${sql.join(licenseStates)})`);
  }
  if (collectionId !== undefined) {
    conditions.push(sql`s.pack_id IN (SELECT id FROM packs WHERE collection_id = ${collectionId})`);
  }
  for (const ids of tagGroups) {
    const given = sql`(${sql.join(ids)})`;
    const isTagged =
      scope === "few packs"
        ? sql`EXISTS (
            SELECT 1 FROM asset_tags WHERE asset_tags.asset_id = s.asset_id AND tag_id IN ${given}
          )`
        : sql`+s.row_no IN (
            SELECT tagged.row_no FROM asset_tags
            CROSS JOIN asset_search AS tagged INDEXED BY asset_search_rows
              ON tagged.asset_id = asset_tags.asset_id
            WHERE asset_tags.tag_id IN ${given}
          )`;
    conditions.push(sql`(
      s.pack_id IN (SELECT pack_id FROM pack_tags WHERE tag_id IN ${given}) OR ${isTagged}
    )`);
  }
  return sql<boolean>`${sql.join(conditions, sql` AND `)}`;
}

/**
 * The same for a statement that reads the whole library, with the text. The plus keeps SQLite from
 * looking up each match by its number. Reading one index of all assets in the order of their packs
 * is faster when there are many.
 */
function matchesSearch(search: Search): RawBuilder<boolean> {
  const others = matchesFilter(search, "library");
  if (search.match === null) return others;
  return sql<boolean>`${others}
    AND +s.row_no IN (SELECT rowid FROM assets_fts WHERE assets_fts MATCH ${search.match})`;
}

interface PackMatches {
  readonly packId: string;
  readonly total: number;
  /** The rank of the best match, or 0 when the search is not ranked. */
  readonly rank: number;
}

async function countByPack(ctx: Context, search: Search): Promise<readonly PackMatches[]> {
  const query = search.isRanked
    ? sql<PackMatches>`
        WITH ranks AS MATERIALIZED (
          SELECT rowid AS row_no, ${RANK} AS rank FROM assets_fts
          WHERE assets_fts MATCH ${search.match}
        )
        SELECT s.pack_id AS "packId", count(*) AS total, min(ranks.rank) AS rank
        FROM ranks CROSS JOIN asset_search AS s ON s.row_no = ranks.row_no
        WHERE ${matchesFilter(search, "library")} GROUP BY s.pack_id`
    : sql<PackMatches>`
        SELECT s.pack_id AS "packId", count(*) AS total, 0 AS rank FROM asset_search AS s
        WHERE ${matchesSearch(search)} GROUP BY s.pack_id`;
  return (await query.execute(ctx.db)).rows;
}

interface FoundAsset extends SortPlace {
  readonly packId: string;
}

/** The first assets of each pack that match, after a place in the list if one is given. */
async function findAssets(
  ctx: Context,
  search: Search,
  packIds: readonly string[],
  limit: number,
  after: SortPlace | null,
): Promise<readonly FoundAsset[]> {
  if (packIds.length === 0) return [];
  if (search.match !== null) {
    return findTextMatches(ctx, search, search.match, packIds, limit, after);
  }
  const found: FoundAsset[] = [];
  for (const packId of packIds) {
    // An index holds the assets of a pack by name, so each pack is read only as far as needed.
    const { rows } = await sql<FoundAsset>`
      SELECT s.asset_id AS id, s.pack_id AS "packId", s.name_key AS "nameKey", 0 AS rank
      FROM asset_search AS s
      WHERE s.pack_id = ${packId} AND ${matchesFilter(search, "few packs")}
        ${after ? sql`AND (s.name_key, s.asset_id) > (${after.nameKey}, ${after.id})` : sql``}
      ORDER BY s.name_key, s.asset_id LIMIT ${limit}
    `.execute(ctx.db);
    found.push(...rows);
  }
  return found;
}

/**
 * One statement for all packs, because each one that reads a word in `assets_fts` reads all of its
 * matches first, and a common word has hundreds of thousands.
 */
async function findTextMatches(
  ctx: Context,
  search: Search,
  match: string,
  packIds: readonly string[],
  limit: number,
  after: SortPlace | null,
): Promise<readonly FoundAsset[]> {
  const { isRanked } = search;
  const inPacks = sql`assets_fts MATCH ${match} AND ${isRowOf(packIds)}`;
  const rank = isRanked ? sql`ranks.rank` : sql`0`;
  const { rows } = await sql<FoundAsset>`
    WITH ${isRanked ? sql`ranks AS MATERIALIZED (SELECT rowid AS row_no, ${RANK} AS rank FROM assets_fts WHERE ${inPacks}),` : sql``}
    places AS (
      SELECT s.asset_id, s.pack_id, s.name_key, ${rank} AS rank, row_number() OVER (
        PARTITION BY s.pack_id ORDER BY ${rank}, s.name_key, s.asset_id
      ) AS place
      FROM ${isRanked ? sql`ranks CROSS JOIN asset_search AS s ON s.row_no = ranks.row_no` : sql`asset_search AS s`}
      WHERE s.pack_id IN (${sql.join(packIds)})
        AND ${matchesFilter(search, "few packs")}
        ${isRanked ? sql`` : sql`AND +s.row_no IN (SELECT rowid FROM assets_fts WHERE ${inPacks})`}
        ${after ? sql`AND (${rank}, s.name_key, s.asset_id) > (${after.rank}, ${after.nameKey}, ${after.id})` : sql``}
    )
    SELECT asset_id AS id, pack_id AS "packId", name_key AS "nameKey", rank FROM places
    WHERE place <= ${limit} ORDER BY pack_id, place
  `.execute(ctx.db);
  return rows;
}

/**
 * Limits a search in `assets_fts` to the part where the rows of these packs are. The rows of one
 * pack follow each other, so for a single pack this is exactly its own.
 */
function isRowOf(packIds: readonly string[]): RawBuilder<boolean> {
  const given = sql`(${sql.join(packIds)})`;
  return sql<boolean>`rowid
    BETWEEN (SELECT min(row_no) FROM asset_search WHERE pack_id IN ${given})
    AND (SELECT max(row_no) FROM asset_search WHERE pack_id IN ${given})`;
}

type PackDetails = Omit<Shelf, "total" | "assets">;

async function describePacks(
  ctx: Context,
  packIds: readonly string[],
): Promise<ReadonlyMap<string, PackDetails>> {
  const rows = await ctx.db
    .selectFrom("packs")
    .leftJoin("licenses", "licenses.id", "packs.license_id")
    .select([
      "packs.id as packId",
      "packs.name",
      "packs.vendor",
      "packs.license_id as licenseId",
      "licenses.name as licenseName",
      "packs.license_state as licenseState",
    ])
    .where("packs.id", "in", packIds)
    .execute();
  return new Map(
    rows.map((row) => [row.packId, { ...row, licenseState: row.licenseState as LicenseState }]),
  );
}

/** Loads what a card shows, in the given order. An asset that is gone by now is left out. */
async function loadCards(
  ctx: Context,
  assets: readonly { readonly id: string }[],
): Promise<readonly AssetCard[]> {
  const cards = new Map<string, AssetCard>();
  for (const chunk of inChunks(assets)) {
    for (const card of await loadChunk(
      ctx,
      chunk.map((asset) => asset.id),
    )) {
      cards.set(card.id, card);
    }
  }
  return assets.flatMap(({ id }) => cards.get(id) ?? []);
}

async function loadChunk(ctx: Context, ids: readonly string[]): Promise<readonly AssetCard[]> {
  const rows = await ctx.db
    .selectFrom("assets")
    .innerJoin("asset_search", "asset_search.asset_id", "assets.id")
    .innerJoin("files", "files.id", "assets.primary_file_id")
    .leftJoin("provenance", (join) =>
      join
        .onRef("provenance.entity_id", "=", "assets.id")
        .on("provenance.entity", "=", "asset")
        .on("provenance.field", "=", "name"),
    )
    .select([
      "assets.id",
      "assets.pack_id as packId",
      "assets.name",
      "assets.kind",
      "assets.style",
      "asset_search.license_state as licenseState",
      "asset_search.has_preview",
      "files.rel_path as path",
      "files.sha256",
      "files.width",
      "files.height",
      "provenance.source",
      "provenance.accepted_at",
    ])
    .where("assets.id", "in", ids)
    .execute();
  const tags = await loadTags(ctx, ids);
  // Most assets are shown by their primary file. An animation can have thousands of others, so
  // they are read only where they are needed.
  const isOwnPreview = (row: { readonly path: string }): boolean =>
    choosePreviewFile([{ path: row.path, isPrimary: true }]) !== null;
  const others = await loadOtherPreviews(
    ctx,
    rows.filter((row) => row.has_preview === 1 && !isOwnPreview(row)).map((row) => row.id),
  );
  return rows.map((row) => {
    const preview = isOwnPreview(row) ? row : (others.get(row.id) ?? null);
    const { width, height } = row.width === null && preview ? preview : row;
    return {
      id: row.id,
      packId: row.packId,
      name: row.name,
      kind: row.kind as AssetKind,
      path: row.path,
      width,
      height,
      isPixelArt: isPixelArt({ width, height, style: row.style, tags: tags.get(row.id) ?? [] }),
      previewKey: preview?.sha256 ?? null,
      licenseState: row.licenseState as LicenseState,
      isAgentNamed: row.source === "agent" && row.accepted_at === null,
    };
  });
}

/** The names of the tags of each asset and of its pack. */
async function loadTags(
  ctx: Context,
  ids: readonly string[],
): Promise<ReadonlyMap<string, readonly string[]>> {
  const own = ctx.db
    .selectFrom("asset_tags")
    .innerJoin("tags", "tags.id", "asset_tags.tag_id")
    .select(["asset_tags.asset_id as id", "tags.name"])
    .where("asset_tags.asset_id", "in", ids);
  const inherited = ctx.db
    .selectFrom("assets")
    .innerJoin("pack_tags", "pack_tags.pack_id", "assets.pack_id")
    .innerJoin("tags", "tags.id", "pack_tags.tag_id")
    .select(["assets.id", "tags.name"])
    .where("assets.id", "in", ids);
  const rows = await own.unionAll(inherited).execute();
  return new Map(
    [...Map.groupBy(rows, (row) => row.id)].map(([id, tags]) => [id, tags.map((tag) => tag.name)]),
  );
}

interface PreviewFile {
  readonly sha256: string;
  readonly width: number | null;
  readonly height: number | null;
}

async function loadOtherPreviews(
  ctx: Context,
  ids: readonly string[],
): Promise<ReadonlyMap<string, PreviewFile>> {
  if (ids.length === 0) return new Map();
  const rows = await ctx.db
    .selectFrom("files")
    .select(["asset_id", "rel_path as path", "sha256", "width", "height"])
    .where("asset_id", "in", ids)
    .execute();
  const previews = new Map<string, PreviewFile>();
  for (const [id, files] of Map.groupBy(rows, (row) => row.asset_id)) {
    // Their primary files are known to give none.
    const preview = choosePreviewFile(files.map((file) => ({ ...file, isPrimary: false })));
    if (id !== null && preview) previews.set(id, preview);
  }
  return previews;
}
