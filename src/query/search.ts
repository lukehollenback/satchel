import { type RawBuilder, sql } from "kysely";

import type { Context } from "../context.ts";
import type { AssetKind } from "../rules/kinds.ts";
import { naturalSortKey, wordRuns } from "../rules/search-words.ts";
import { foldName } from "../rules/words.ts";
import { type AssetCard, loadCards } from "./asset-cards.ts";
import {
  comparePlaces,
  decodeCursor,
  encodeCursor,
  listKey,
  type Page,
  type SortOrder,
  type SortPlace,
} from "./cursors.ts";
import { readNotices } from "./inbox.ts";
import type { LicenseState } from "./licenses.ts";
import type { PackStatus } from "./packs.ts";
import { remember } from "./remembered.ts";

export type { AssetCard };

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

/** A pack with its first matching assets, in the order in which `listPackAssets` gives them all. */
export interface Shelf {
  readonly packId: string;
  readonly name: string;
  readonly vendor: string | null;
  readonly collection: { readonly id: string; readonly name: string } | null;
  readonly licenseId: string | null;
  readonly licenseName: string | null;
  readonly licenseState: LicenseState;
  /** How many notices the page of the pack has (spec §11.1). */
  readonly notices: number;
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
  const packs = await ctx.db
    .selectFrom("packs")
    .select(["id", "name", "collection_id as collectionId"])
    .execute();
  const matches = addUpPacks(filter, await countMatches(ctx, search));
  const places = packs
    .flatMap(({ id, name, collectionId }): SortPlace[] => {
      const match = matches.get(id);
      const isShown = filter.collectionId === undefined || collectionId === filter.collectionId;
      return match && isShown ? [{ rank: match.rank, nameKey: naturalSortKey(name), id }] : [];
    })
    .sort(comparePlaces);
  const start = after === null ? 0 : findStart(places, after);
  const shown = start === -1 ? [] : places.slice(start, start + page.limit);
  const last = shown.at(-1);
  const hasMore = last !== undefined && last !== places.at(-1);

  const packIds = shown.map((place) => place.id);
  const details = await describePacks(ctx, packIds);
  const found = await findAssets(ctx, search, packIds, page.perShelf, null);
  const notices = await readNotices(ctx);
  const cards = Map.groupBy(await loadCards(ctx, found, notices), (card) => card.packId);
  return {
    items: packIds.flatMap((id) => {
      const pack = details.get(id);
      const total = matches.get(id)?.total ?? 0;
      if (!pack) return [];
      return [{ ...pack, notices: notices.ofPack(id).length, total, assets: cards.get(id) ?? [] }];
    }),
    nextCursor: hasMore ? encodeCursor(key, { order: orderOf(search), place: last }) : null,
  };
}

/**
 * Where a list goes on after the last pack that was given. Any change of the library moves all ranks,
 * so it is where that pack stands now. Only when it is gone does its old place count.
 */
function findStart(places: readonly SortPlace[], after: SortPlace): number {
  const last = places.findIndex(({ id }) => id === after.id);
  return last === -1 ? places.findIndex((place) => comparePlaces(place, after) > 0) : last + 1;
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
    items: await loadCards(ctx, shown, await readNotices(ctx)),
    nextCursor:
      last && found.length > shown.length
        ? encodeCursor(key, { order: orderOf(search), place: last })
        : null,
  };
}

export async function countFacets(ctx: Context, filter: AssetFilter): Promise<Facets> {
  const { collectionId } = filter;
  const matches = await countMatches(ctx, await openSearch(ctx, filter, MAX_RANKED));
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
  for (const { packId, kind, licenseState, count } of matches) {
    const collection = collections.get(packId)?.collectionId;
    const isKind = allows(filter.kinds, kind);
    const isState = allows(filter.licenseStates, licenseState);
    const isCollection = collectionId === undefined || collection === collectionId;
    if (isState && isCollection) add(kindCounts, kind, count);
    if (isKind && isCollection) add(stateCounts, licenseState, count);
    if (isKind && isState && collection !== undefined) add(collectionCounts, collection, count);
    if (isKind && isState && isCollection) {
      total += count;
      packIds.add(packId);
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

/** Whether a choice allows a value. Without a choice, all are allowed. */
const allows = <T>(chosen: readonly T[] | undefined, value: T): boolean =>
  !chosen?.length || chosen.includes(value);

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
}

/** The ids of the tags that a filter names. An asset needs one out of each group. */
type TagGroups = readonly (readonly string[])[];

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
    if (match === null) return false;
    const key = JSON.stringify(["is ranked", match, maxRanked]);
    return remember(ctx, key, async () => !(await hasMoreMatches(ctx, match, maxRanked)));
  };
  return { filter, match, isRanked: await isRanked() };
}

const orderOf = ({ isRanked }: Search): SortOrder => (isRanked ? "rank" : "name");

/** The same for two filters that find the same assets, however they are written. */
function keyOf(list: string, filter: AssetFilter): string {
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

/**
 * Tags are named as a person reads them, and two that differ only in case or category are one. An
 * import can add such a tag at any time, so whoever keeps a result looks the ids up as part of it.
 */
async function findTagGroups(
  ctx: Context,
  { tags = [], tagMode = "all" }: AssetFilter,
): Promise<TagGroups> {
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
  filter: AssetFilter,
  tagGroups: TagGroups,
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

/** The matches of one kind and license state in one pack. */
interface MatchGroup {
  readonly packId: string;
  readonly kind: AssetKind;
  readonly licenseState: LicenseState;
  readonly count: number;
  /** The rank of the best match, or 0 when the search is not ranked. */
  readonly rank: number;
}

/**
 * Counts the matches as if no kind, license state or collection were chosen, because the facets
 * show those too. The shelves and the facets of a search are added up from this one result, and so
 * are those of the next choice. Reading every match is the slowest part of a search, so it is done
 * once.
 */
async function countMatches(ctx: Context, search: Search): Promise<readonly MatchGroup[]> {
  const { kinds, licenseStates, collectionId, ...common } = search.filter;
  const key = keyOf(`matches by ${orderOf(search)}`, common);
  return remember(ctx, key, async () => {
    // Looked up in here and not before, or a tag that was added in between would be missing from a
    // count that is kept as a newer one.
    const tagGroups = await findTagGroups(ctx, common);
    const query = groupMatches({ ...search, filter: common }, tagGroups);
    return (await query.execute(ctx.db)).rows;
  });
}

function groupMatches(
  { filter, match, isRanked }: Search,
  tagGroups: TagGroups,
): RawBuilder<MatchGroup> {
  const isFound = matchesFilter(filter, tagGroups, "library");
  const group = sql`s.pack_id AS "packId", s.kind, s.license_state AS "licenseState",
    count(*) AS count`;
  if (isRanked) {
    return sql<MatchGroup>`
      WITH ranks AS MATERIALIZED (
        SELECT rowid AS row_no, ${RANK} AS rank FROM assets_fts WHERE assets_fts MATCH ${match}
      )
      SELECT ${group}, min(ranks.rank) AS rank
      FROM ranks CROSS JOIN asset_search AS s ON s.row_no = ranks.row_no
      WHERE ${isFound} GROUP BY s.pack_id, s.kind, s.license_state`;
  }
  // The plus keeps SQLite from looking up each match by its number. Reading one index of all
  // assets in the order of their packs is faster when there are many.
  const hasText =
    match === null
      ? sql``
      : sql`AND +s.row_no IN (SELECT rowid FROM assets_fts WHERE assets_fts MATCH ${match})`;
  return sql<MatchGroup>`
    SELECT ${group}, 0 AS rank FROM asset_search AS s
    WHERE ${isFound} ${hasText} GROUP BY s.pack_id, s.kind, s.license_state`;
}

interface PackMatches {
  readonly total: number;
  readonly rank: number;
}

/** How many assets of each pack have an allowed kind and license state, and their best rank. */
function addUpPacks(
  { kinds, licenseStates }: AssetFilter,
  groups: readonly MatchGroup[],
): ReadonlyMap<string, PackMatches> {
  const packs = new Map<string, PackMatches>();
  for (const { packId, kind, licenseState, count, rank } of groups) {
    if (!allows(kinds, kind) || !allows(licenseStates, licenseState)) continue;
    const pack = packs.get(packId);
    packs.set(packId, {
      total: (pack?.total ?? 0) + count,
      rank: Math.min(pack?.rank ?? rank, rank),
    });
  }
  return packs;
}

interface FoundAsset extends SortPlace {
  readonly packId: string;
}

/**
 * The first assets of each pack that match, after an asset of the list if one is given. They begin
 * after the place that it has now, and after its old one when it no longer matches.
 */
async function findAssets(
  ctx: Context,
  search: Search,
  packIds: readonly string[],
  limit: number,
  after: SortPlace | null,
): Promise<readonly FoundAsset[]> {
  if (packIds.length === 0) return [];
  const tagGroups = await findTagGroups(ctx, search.filter);
  const isFound = matchesFilter(search.filter, tagGroups, "few packs");
  if (search.match !== null) {
    return findTextMatches(ctx, search, isFound, packIds, limit, after);
  }
  const nameKeyNow = ({ id, nameKey }: SortPlace) => sql`coalesce(
    (SELECT s.name_key FROM asset_search AS s WHERE s.asset_id = ${id} AND ${isFound}), ${nameKey}
  )`;
  const found: FoundAsset[] = [];
  for (const packId of packIds) {
    // An index holds the assets of a pack by name, so each pack is read only as far as needed.
    const { rows } = await sql<FoundAsset>`
      SELECT s.asset_id AS id, s.pack_id AS "packId", s.name_key AS "nameKey", 0 AS rank
      FROM asset_search AS s
      WHERE s.pack_id = ${packId} AND ${isFound}
        ${after ? sql`AND (s.name_key, s.asset_id) > (${nameKeyNow(after)}, ${after.id})` : sql``}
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
  { match, isRanked }: Search,
  isFound: RawBuilder<boolean>,
  packIds: readonly string[],
  limit: number,
  after: SortPlace | null,
): Promise<readonly FoundAsset[]> {
  const inPacks = sql`assets_fts MATCH ${match} AND ${isRowOf(packIds)}`;
  const rank = isRanked ? sql`ranks.rank` : sql`0`;
  const now = (column: "rank" | "name_key", old: number | string, id: string) =>
    sql`coalesce((SELECT ${sql.ref(column)} FROM matches WHERE asset_id = ${id}), ${old})`;
  const isAfter = ({ rank, nameKey, id }: SortPlace) => sql`WHERE (rank, name_key, asset_id) > (
    ${now("rank", rank, id)}, ${now("name_key", nameKey, id)}, ${id}
  )`;
  const { rows } = await sql<FoundAsset>`
    WITH ${isRanked ? sql`ranks AS MATERIALIZED (SELECT rowid AS row_no, ${RANK} AS rank FROM assets_fts WHERE ${inPacks}),` : sql``}
    matches AS MATERIALIZED (
      SELECT s.asset_id, s.pack_id, s.name_key, ${rank} AS rank
      FROM ${isRanked ? sql`ranks CROSS JOIN asset_search AS s ON s.row_no = ranks.row_no` : sql`asset_search AS s`}
      WHERE s.pack_id IN (${sql.join(packIds)})
        AND ${isFound}
        ${isRanked ? sql`` : sql`AND +s.row_no IN (SELECT rowid FROM assets_fts WHERE ${inPacks})`}
    ),
    places AS (
      SELECT *, row_number() OVER (
        PARTITION BY pack_id ORDER BY rank, name_key, asset_id
      ) AS place
      FROM matches ${after ? isAfter(after) : sql``}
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

type PackDetails = Omit<Shelf, "total" | "assets" | "notices">;

async function describePacks(
  ctx: Context,
  packIds: readonly string[],
): Promise<ReadonlyMap<string, PackDetails>> {
  const rows = await ctx.db
    .selectFrom("packs")
    .leftJoin("licenses", "licenses.id", "packs.license_id")
    .leftJoin("collections", "collections.id", "packs.collection_id")
    .select([
      "packs.id as packId",
      "packs.name",
      "packs.vendor",
      "packs.license_id as licenseId",
      "licenses.name as licenseName",
      "packs.license_state as licenseState",
      "collections.id as collectionId",
      "collections.name as collectionName",
    ])
    .where("packs.id", "in", packIds)
    .execute();
  return new Map(
    rows.map(({ collectionId, collectionName, ...row }) => [
      row.packId,
      {
        ...row,
        licenseState: row.licenseState as LicenseState,
        collection: collectionId === null ? null : { id: collectionId, name: collectionName ?? "" },
      },
    ]),
  );
}
