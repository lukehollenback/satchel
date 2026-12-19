import { type RawBuilder, sql } from "kysely";

import type { Context } from "../context.ts";
import { inSnapshot } from "../db/database.ts";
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
import { type Notices, readNotices } from "./inbox.ts";
import type { LicenseState } from "./licenses.ts";
import { type Named, toNamed } from "./named.ts";
import type { PackStatus } from "./packs.ts";
import { type OpenPolicy, openPolicy } from "./policy-judge.ts";
import { readConsistently, remember } from "./remembered.ts";

export type { AssetCard };

/** What to show. Each part that is left out or empty allows everything, except for `statuses`. */
export interface AssetFilter {
  /** Plain text. Every word of it has to be there, and the last one may be unfinished. */
  readonly query?: string;
  readonly kinds?: readonly AssetKind[];
  readonly packIds?: readonly string[];
  readonly collectionIds?: readonly string[];
  readonly vendorIds?: readonly string[];
  /** An asset has the one that applies to it, its own or else that of its pack. */
  readonly licenseIds?: readonly string[];
  /** Names of tags. An asset also has the tags of its pack. */
  readonly tags?: readonly string[];
  /** Whether an asset needs all of the tags, which is the default, or any of them. */
  readonly tagMode?: "all" | "any";
  readonly licenseStates?: readonly LicenseState[];
  /** Without it, every status but `ignored` is shown. */
  readonly statuses?: readonly PackStatus[];
  /** Says of each asset what blocks it. Only with a `result` are assets left out (spec §8). */
  readonly policy?: { readonly id: string; readonly result?: "allowed" | "blocked" };
}

/** A pack with its first matching assets, in the order in which `listPackAssets` gives them all. */
export interface Shelf {
  readonly packId: string;
  readonly name: string;
  readonly vendor: Named | null;
  readonly collection: Named | null;
  readonly licenseId: string | null;
  readonly licenseName: string | null;
  readonly licenseState: LicenseState;
  /** How many notices the page of the pack has (spec §11.1). */
  readonly notices: number;
  /** How many assets of the pack match. */
  readonly total: number;
  /** How many of them pass the policy, whichever result was chosen. Null without a policy. */
  readonly allowed: number | null;
  readonly assets: readonly AssetCard[];
}

export interface FacetCount<T> {
  readonly value: T;
  readonly count: number;
}

/** A choice with the id of what it is, and its name for a person. */
export type NamedFacetCount = FacetCount<string> & { readonly name: string };

/**
 * How many assets match. Each list of choices is counted as if the filter did not have that part,
 * so that a person sees what another choice would give. Choices without a match are left out.
 */
export interface Facets {
  readonly total: number;
  readonly packs: number;
  readonly kinds: readonly FacetCount<AssetKind>[];
  readonly licenseStates: readonly FacetCount<LicenseState>[];
  /** The licenses that apply. Assets without one are in no row, as in the next two lists. */
  readonly licenses: readonly NamedFacetCount[];
  readonly collections: readonly NamedFacetCount[];
  readonly vendors: readonly NamedFacetCount[];
  /** Null without a policy. */
  readonly policy: { readonly allowed: number; readonly blocked: number } | null;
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

interface ShelvesPage {
  readonly cursor?: string;
  readonly limit: number;
  readonly perShelf: number;
}

/**
 * The packs with a match, each with its first matching assets and how many there are. All of it is
 * about one state of the library (AC-L32). Only the notices are those of the Inbox as it was read
 * last, which is so in every list and every page of details.
 */
export async function searchShelves(
  ctx: Context,
  filter: AssetFilter,
  page: ShelvesPage,
  { maxRanked = MAX_RANKED }: SearchOptions = {},
): Promise<Page<Shelf>> {
  const notices = await readNotices(ctx);
  return readConsistently(ctx, (tx) => readShelves(tx, filter, page, maxRanked, notices));
}

async function readShelves(
  ctx: Context,
  filter: AssetFilter,
  page: ShelvesPage,
  maxRanked: number,
  notices: Notices,
): Promise<Page<Shelf>> {
  const key = keyOf("shelves", filter);
  const from = page.cursor === undefined ? null : decodeCursor(key, page.cursor);
  const after = from?.place ?? null;
  const search = await openSearch(ctx, filter, maxRanked, from?.order);
  const packs = await ctx.db
    .selectFrom("packs")
    .select(["id", "name", "collection_id as collectionId", "vendor_id as vendorId"])
    .execute();
  const matches = addUpPacks(search, await countMatches(ctx, search));
  const places = packs
    .flatMap(({ id, name, collectionId, vendorId }): SortPlace[] => {
      const match = matches.get(id);
      const isShown =
        allows(filter.collectionIds, collectionId) && allows(filter.vendorIds, vendorId);
      return match && match.total > 0 && isShown
        ? [{ rank: match.rank, nameKey: naturalSortKey(name), id }]
        : [];
    })
    .sort(comparePlaces);
  const start = after === null ? 0 : findStart(places, after);
  const shown = start === -1 ? [] : places.slice(start, start + page.limit);
  const last = shown.at(-1);
  const hasMore = last !== undefined && last !== places.at(-1);

  const packIds = shown.map((place) => place.id);
  const details = await describePacks(ctx, packIds);
  const found = await findAssets(ctx, search, packIds, page.perShelf, null);
  const cards = Map.groupBy(
    await loadCards(ctx, found, notices, search.policy),
    (card) => card.packId,
  );
  return {
    items: packIds.flatMap((id) => {
      const pack = details.get(id);
      const { total = 0, allowed = 0 } = matches.get(id) ?? {};
      if (!pack) return [];
      const counts = {
        notices: notices.ofPack(id).length,
        total,
        allowed: search.policy && allowed,
      };
      return [{ ...pack, ...counts, assets: cards.get(id) ?? [] }];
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

/** The assets of the pack `packId` that match: the best first when there is a query, otherwise by name. */
export async function listPackAssets(
  ctx: Context,
  filter: AssetFilter & { readonly packId: string },
  page: { readonly cursor?: string; readonly limit: number },
  { maxRanked = MAX_RANKED }: SearchOptions = {},
): Promise<Page<AssetCard>> {
  const key = keyOf(`assets of ${filter.packId}`, filter);
  const from = page.cursor === undefined ? null : decodeCursor(key, page.cursor);
  const notices = await readNotices(ctx);
  // Both are remembered, which needs to be outside of the snapshot.
  const order = from?.order ?? (await chooseOrder(ctx, toMatch(filter.query ?? ""), maxRanked));
  return inSnapshot(ctx, async (tx) => {
    const search = await openSearch(tx, filter, maxRanked, order);
    const places = [filter.packId];
    const found = await findAssets(tx, search, places, page.limit + 1, from?.place ?? null);
    const shown = found.slice(0, page.limit);
    const last = shown.at(-1);
    return {
      items: await loadCards(tx, shown, notices, search.policy),
      nextCursor:
        last && found.length > shown.length ? encodeCursor(key, { order, place: last }) : null,
    };
  });
}

/** How many assets match, all of it about one state of the library (AC-L32). */
export function countFacets(ctx: Context, filter: AssetFilter): Promise<Facets> {
  return readConsistently(ctx, (tx) => readFacets(tx, filter));
}

async function readFacets(ctx: Context, filter: AssetFilter): Promise<Facets> {
  const search = await openSearch(ctx, filter, MAX_RANKED);
  const matches = await countMatches(ctx, search);
  const packs = await ctx.db
    .selectFrom("packs")
    .select(["id", "collection_id as collectionId", "vendor_id as vendorId"])
    .execute();
  const groups = new Map(packs.map((pack) => [pack.id, pack]));

  const kindCounts = new Map<AssetKind, number>();
  const stateCounts = new Map<LicenseState, number>();
  const licenseCounts = new Map<string, number>();
  const collectionCounts = new Map<string, number>();
  const vendorCounts = new Map<string, number>();
  const packIds = new Set<string>();
  const policy = { allowed: 0, blocked: 0 };
  let total = 0;
  for (const match of matches) {
    const { packId, kind, licenseId, licenseState, count } = match;
    const { collectionId = null, vendorId = null } = groups.get(packId) ?? {};
    const isKind = allows(filter.kinds, kind);
    const isState = allows(filter.licenseStates, licenseState);
    const isLicense = allows(filter.licenseIds, licenseId);
    const isCollection = allows(filter.collectionIds, collectionId);
    const isVendor = allows(filter.vendorIds, vendorId);
    const misses = [isKind, isState, isLicense, isCollection, isVendor].filter((is) => !is).length;
    /** Whether the match has everything that is chosen in the other lists. */
    const countsFor = (isThis: boolean): boolean => misses === 0 || (misses === 1 && !isThis);
    const result = judgeMatch(search, match);
    if (misses === 0 && result) policy[result] += count;
    if (!isChosen(filter, result)) continue;
    if (countsFor(isKind)) add(kindCounts, kind, count);
    if (countsFor(isState)) add(stateCounts, licenseState, count);
    if (countsFor(isLicense)) add(licenseCounts, licenseId, count);
    if (countsFor(isCollection)) add(collectionCounts, collectionId, count);
    if (countsFor(isVendor)) add(vendorCounts, vendorId, count);
    if (misses === 0) {
      total += count;
      packIds.add(packId);
    }
  }
  return {
    total,
    packs: packIds.size,
    kinds: toFacet(kindCounts),
    licenseStates: toFacet(stateCounts),
    licenses: await withNames(ctx, "licenses", licenseCounts),
    collections: await withNames(ctx, "collections", collectionCounts),
    vendors: await withNames(ctx, "vendors", vendorCounts),
    policy: search.policy && policy,
  };
}

async function withNames(
  { db }: Context,
  table: "licenses" | "collections" | "vendors",
  counts: ReadonlyMap<string, number>,
): Promise<readonly NamedFacetCount[]> {
  if (counts.size === 0) return [];
  const rows = await db.selectFrom(table).select(["id", "name"]).execute();
  const names = new Map(rows.map((row) => [row.id, row.name]));
  return toFacet(counts).map((row) => ({ ...row, name: names.get(row.value) ?? "" }));
}

type PolicyOutcome = "allowed" | "blocked";

/** What the policy of a search says about assets with this license, or null without a policy. */
function judgeMatch(
  { policy }: Pick<Search, "policy">,
  { licenseId, licenseState }: Pick<MatchGroup, "licenseId" | "licenseState">,
): PolicyOutcome | null {
  if (policy === null) return null;
  return policy.judge.allows(licenseId, licenseState) ? "allowed" : "blocked";
}

const isChosen = ({ policy }: AssetFilter, outcome: PolicyOutcome | null): boolean =>
  policy?.result === undefined || policy.result === outcome;

export type AssetCount = Pick<MatchGroup, "packId" | "licenseId" | "licenseState" | "count">;

/**
 * How many assets are in which pack and have which license in which state, without ignored ones. It
 * is the count that the library shows without any filter, so neither a policy nor a suggestion
 * needs another one (AC-L32).
 */
export function countAssets(ctx: Context): Promise<readonly AssetCount[]> {
  return countMatches(ctx, { filter: {}, match: null, isRanked: false, policy: null });
}

/** Whether a choice allows a value, which is null for none. Without a choice, all are allowed. */
const allows = <T>(chosen: readonly T[] | undefined, value: T | null): boolean =>
  !chosen?.length || (value !== null && chosen.includes(value));

function add<T>(counts: Map<T, number>, value: T | null, count: number): void {
  if (value !== null) counts.set(value, (counts.get(value) ?? 0) + count);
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
  readonly policy: OpenPolicy | null;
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
  const isRanked = (order ?? (await chooseOrder(ctx, match, maxRanked))) === "rank";
  const policy = filter.policy ? await openPolicy(ctx, filter.policy.id) : null;
  return { filter, match, isRanked, policy };
}

async function chooseOrder(
  ctx: Context,
  match: string | null,
  maxRanked: number,
): Promise<SortOrder> {
  if (match === null) return "name";
  const key = JSON.stringify(["has too many to rank", match, maxRanked]);
  const isTooMuch = await remember(ctx, key, () => hasMoreMatches(ctx, match, maxRanked));
  return isTooMuch ? "name" : "rank";
}

const orderOf = ({ isRanked }: Search): SortOrder => (isRanked ? "rank" : "name");

/** The same for two filters that find the same assets, however they are written. */
function keyOf(list: string, filter: AssetFilter): string {
  const { query = "", kinds, tags = [], tagMode, licenseStates, policy } = filter;
  const sorted = (values: readonly string[] = []): readonly string[] => [...new Set(values)].sort();
  const tagNames = sorted(tags.map(foldName));
  return listKey([
    list,
    toMatch(query),
    sorted(kinds),
    sorted(filter.packIds),
    sorted(filter.collectionIds),
    sorted(filter.vendorIds),
    sorted(filter.licenseIds),
    tagNames,
    tagNames.length > 1 && tagMode === "any",
    sorted(licenseStates),
    sorted(filter.statuses),
    policy ? [policy.id, policy.result ?? null] : null,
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
  const { kinds, licenseStates, statuses, packIds, collectionIds, vendorIds, licenseIds } = filter;
  const conditions: RawBuilder<unknown>[] = [
    statuses?.length
      ? sql`s.status IN (${sql.join(statuses)})`
      : sql`s.status <> ${sql.lit("ignored")}`,
  ];
  if (packIds?.length) conditions.push(sql`s.pack_id IN (${sql.join(packIds)})`);
  if (kinds?.length) conditions.push(sql`s.kind IN (${sql.join(kinds)})`);
  if (licenseStates?.length) {
    conditions.push(sql`s.license_state IN (${sql.join(licenseStates)})`);
  }
  if (licenseIds?.length) conditions.push(sql`s.license_id IN (${sql.join(licenseIds)})`);
  if (collectionIds?.length) {
    conditions.push(
      sql`s.pack_id IN (SELECT id FROM packs WHERE collection_id IN (${sql.join(collectionIds)}))`,
    );
  }
  if (vendorIds?.length) {
    conditions.push(
      sql`s.pack_id IN (SELECT id FROM packs WHERE vendor_id IN (${sql.join(vendorIds)}))`,
    );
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

/** The assets that the chosen result of a policy leaves, see `PolicyJudge`. */
function matchesPolicy({ filter, policy }: Search): RawBuilder<boolean> {
  const result = filter.policy?.result;
  if (policy === null || result === undefined) return sql<boolean>`true`;
  const allowed = sql`(coalesce(s.license_id, '') || ' ' || s.license_state) IN (
    SELECT value FROM json_each(${JSON.stringify(policy.judge.listAllowed())})
  )`;
  return result === "allowed" ? sql<boolean>`${allowed}` : sql<boolean>`NOT ${allowed}`;
}

/** The matches of one kind, license and license state in one pack. */
interface MatchGroup {
  readonly packId: string;
  readonly kind: AssetKind;
  readonly licenseId: string | null;
  readonly licenseState: LicenseState;
  readonly count: number;
  /** The rank of the best match, or 0 when the search is not ranked. */
  readonly rank: number;
}

/**
 * Counts the matches as if no kind, license, license state, collection, vendor or policy were
 * chosen, because the facets show those too. The shelves and the facets of a search are added up
 * from this one result, and so are those of the next choice. Reading every match is the slowest
 * part of a search, so it is done once.
 */
async function countMatches(ctx: Context, search: Search): Promise<readonly MatchGroup[]> {
  const { kinds, licenseStates, licenseIds, collectionIds, vendorIds, policy, ...common } =
    search.filter;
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
    s.license_id AS "licenseId", count(*) AS count`;
  const by = sql`GROUP BY s.pack_id, s.kind, s.license_state, s.license_id`;
  if (isRanked) {
    return sql<MatchGroup>`
      WITH ranks AS MATERIALIZED (
        SELECT rowid AS row_no, ${RANK} AS rank FROM assets_fts WHERE assets_fts MATCH ${match}
      )
      SELECT ${group}, min(ranks.rank) AS rank
      FROM ranks CROSS JOIN asset_search AS s ON s.row_no = ranks.row_no
      WHERE ${isFound} ${by}`;
  }
  // The plus keeps SQLite from looking up each match by its number. Reading one index of all
  // assets in the order of their packs is faster when there are many.
  const hasText =
    match === null
      ? sql``
      : sql`AND +s.row_no IN (SELECT rowid FROM assets_fts WHERE assets_fts MATCH ${match})`;
  return sql<MatchGroup>`
    SELECT ${group}, 0 AS rank FROM asset_search AS s
    WHERE ${isFound} ${hasText} ${by}`;
}

interface PackMatches {
  readonly total: number;
  /** How many pass the policy, whichever result was chosen. */
  readonly allowed: number;
  readonly rank: number;
}

/** How many assets of each pack have what was chosen, and their best rank. */
function addUpPacks(
  search: Search,
  groups: readonly MatchGroup[],
): ReadonlyMap<string, PackMatches> {
  const { kinds, licenseStates, licenseIds } = search.filter;
  const packs = new Map<string, PackMatches>();
  for (const group of groups) {
    const { packId, kind, licenseId, licenseState, count, rank } = group;
    if (!allows(kinds, kind) || !allows(licenseStates, licenseState)) continue;
    if (!allows(licenseIds, licenseId)) continue;
    const outcome = judgeMatch(search, group);
    const isFound = isChosen(search.filter, outcome);
    const pack = packs.get(packId) ?? { total: 0, allowed: 0, rank: Number.POSITIVE_INFINITY };
    packs.set(packId, {
      total: pack.total + (isFound ? count : 0),
      allowed: pack.allowed + (outcome === "allowed" ? count : 0),
      rank: isFound ? Math.min(pack.rank, rank) : pack.rank,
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
  const isFound = sql<boolean>`${matchesFilter(search.filter, tagGroups, "few packs")}
    AND ${matchesPolicy(search)}`;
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

type PackDetails = Omit<Shelf, "total" | "allowed" | "assets" | "notices">;

async function describePacks(
  ctx: Context,
  packIds: readonly string[],
): Promise<ReadonlyMap<string, PackDetails>> {
  const rows = await ctx.db
    .selectFrom("packs")
    .leftJoin("licenses", "licenses.id", "packs.license_id")
    .leftJoin("collections", "collections.id", "packs.collection_id")
    .leftJoin("vendors", "vendors.id", "packs.vendor_id")
    .select([
      "packs.id as packId",
      "packs.name",
      "packs.license_id as licenseId",
      "licenses.name as licenseName",
      "packs.license_state as licenseState",
      "collections.id as collectionId",
      "collections.name as collectionName",
      "vendors.id as vendorId",
      "vendors.name as vendorName",
    ])
    .where("packs.id", "in", packIds)
    .execute();
  return new Map(
    rows.map(({ collectionId, collectionName, vendorId, vendorName, ...row }) => [
      row.packId,
      {
        ...row,
        licenseState: row.licenseState as LicenseState,
        vendor: toNamed(vendorId, vendorName),
        collection: toNamed(collectionId, collectionName),
      },
    ]),
  );
}
