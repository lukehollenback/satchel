import { sql } from "kysely";

import { auditStamp, type Context, touchStamp } from "../context.ts";
import { inTransaction } from "../db/database.ts";
import { choosePreviewFile } from "../rules/previews.ts";
import { naturalSortKey, searchWords, searchWordsOfPaths } from "../rules/search-words.ts";
import { inChunks } from "./chunks.ts";
import type { PackStatus } from "./packs.ts";

/**
 * Raise this when the rules change that decide what is in the index. The next start then builds it
 * again for the whole library.
 */
const SEARCH_INDEX_VERSION = 4;

/** Few, because no request is answered while one statement changes all of their assets. */
const PACKS_PER_UPDATE = 20;

/** How much of the index of words one statement joins, which takes it some milliseconds. */
const PAGES_PER_STEP = 64;

/**
 * More than a few hundred assets need on average, so the parts never pile up. A large join goes on
 * with the next writes, so that a small edit does not wait for all of it.
 */
const STEPS_PER_WRITE = 4;

/** The license that applies to an asset, its own or else its pack's (spec §7). */
const APPLIED_LICENSE_ID = sql<string | null>`coalesce(assets.license_id, packs.license_id)`;
/** Its state there. */
const APPLIED_LICENSE_STATE = sql<string>`coalesce(
  CASE WHEN assets.license_id IS NULL THEN packs.license_state ELSE assets.license_state END,
  'unknown'
)`;

/**
 * Makes the index of a pack equal to what the library says about it. Whoever changes a pack's
 * name, collection, vendor, assets, files, tags, licenses or statuses calls this once, as the last
 * step of the same transaction, so that nobody finds a pack that is half indexed. It writes every asset of
 * the pack again, so a change of many things calls it once and not after each.
 */
export async function refreshPackSearch(ctx: Context, packId: string): Promise<void> {
  await inTransaction(ctx, async (tx) => {
    await removePack(tx, packId);
    await indexPack(tx, packId);
  });
}

/**
 * Makes the licenses, their states and the statuses in the index right again for these packs. A
 * change of these and nothing else calls this in its transaction instead of `refreshPackSearch`,
 * because it can be about many packs, and the text of all their assets stays the same.
 */
export async function refreshStates(ctx: Context, packIds: readonly string[]): Promise<void> {
  const { updated_at, updated_by } = touchStamp(ctx);
  for (const chunk of inChunks(packIds, PACKS_PER_UPDATE)) {
    await sql`
      UPDATE asset_search
      SET license_id = applied.license_id, license_state = applied.state, status = applied.status,
        updated_at = ${updated_at}, updated_by = ${updated_by}
      FROM (
        SELECT assets.id, assets.status, ${APPLIED_LICENSE_ID} AS license_id,
          ${APPLIED_LICENSE_STATE} AS state
        FROM assets JOIN packs ON packs.id = assets.pack_id
        WHERE assets.pack_id IN (${sql.join(chunk)})
      ) AS applied
      WHERE asset_search.asset_id = applied.id AND (
        asset_search.license_id IS NOT applied.license_id
        OR asset_search.license_state <> applied.state OR asset_search.status <> applied.status
      )
    `.execute(ctx.db);
  }
}

/**
 * Writes the status of these assets to the index. A review changes nothing else, and can be about
 * every asset of the library.
 */
export async function refreshStatus(
  ctx: Context,
  assetIds: readonly string[],
  status: PackStatus,
): Promise<void> {
  for (const chunk of inChunks(assetIds)) {
    await ctx.db
      .updateTable("asset_search")
      .set({ status, ...touchStamp(ctx) })
      .where("asset_id", "in", chunk)
      .execute();
  }
}

/** Builds the index for the whole library again. */
export async function rebuildSearch(ctx: Context): Promise<void> {
  await inTransaction(ctx, async (tx) => {
    await tx.db.deleteFrom("asset_search").execute();
    await sql`INSERT INTO assets_fts (assets_fts) VALUES ('delete-all')`.execute(tx.db);
    for (const { id } of await tx.db.selectFrom("packs").select("id").orderBy("id").execute()) {
      await indexPack(tx, id);
    }
  });
}

/**
 * Builds the index if this version of Satchel has not done so for this library. The note that it
 * did is written in the same transaction, so an interrupted start leaves the work to the next one
 * (AC-A9). It runs after all migrations and not inside one, because it needs the newest tables.
 * `onBuild` is told first when there is something to build, because that can take a while.
 */
export async function ensureSearchIndex(
  ctx: Context,
  onBuild: () => void = () => {},
): Promise<void> {
  await inTransaction(ctx, async (tx) => {
    const { rows } = await sql<{ user_version: number }>`PRAGMA user_version`.execute(tx.db);
    if (rows[0]?.user_version === SEARCH_INDEX_VERSION) return;
    if (await tx.db.selectFrom("assets").select("id").limit(1).executeTakeFirst()) onBuild();
    await rebuildSearch(tx);
    await sql`PRAGMA user_version = ${sql.lit(SEARCH_INDEX_VERSION)}`.execute(tx.db);
  });
}

async function removePack(ctx: Context, packId: string): Promise<void> {
  await ctx.db
    .deleteFrom("assets_fts")
    .where("rowid", "in", (eb) =>
      eb.selectFrom("asset_search").select("row_no").where("pack_id", "=", packId),
    )
    .execute();
  await ctx.db.deleteFrom("asset_search").where("pack_id", "=", packId).execute();
}

/** Adds the assets of a pack that has none in the index. */
async function indexPack(ctx: Context, packId: string): Promise<void> {
  const ids = await listAssetIds(ctx, packId);
  if (ids.length === 0) return;
  const pack = await loadPackWords(ctx, packId);
  // The rows of a pack are numbered without a gap, so that a search inside it can skip the rest.
  let rowNo = await nextRowNumber(ctx);
  for (const chunk of inChunks(ids)) {
    await insertRows(ctx, pack, new Map(chunk.map((id, index) => [id, rowNo + index])));
    rowNo += chunk.length;
  }
}

/**
 * Makes the index right again for assets that only got other words, kinds or statuses, or for all
 * of a pack when none are named. It is for a change of things that many packs have, or of a few
 * assets in a large pack. Every asset keeps its row, so a pack stays in one piece, and no statement
 * is about more than a few hundred of them, so other requests are answered in between (AC-D12).
 */
export async function refreshAssetSearch(
  ctx: Context,
  packId: string,
  assetIds?: readonly string[],
): Promise<void> {
  await inTransaction(ctx, async (tx) => {
    const pack = await loadPackWords(tx, packId);
    for (const chunk of inChunks(assetIds ?? (await listAssetIds(tx, packId)))) {
      const rows = await tx.db
        .selectFrom("asset_search")
        .select(["asset_id", "row_no"])
        .where("asset_id", "in", chunk)
        .execute();
      const rowNumbers = rows.map((row) => row.row_no);
      await tx.db.deleteFrom("assets_fts").where("rowid", "in", rowNumbers).execute();
      await tx.db.deleteFrom("asset_search").where("asset_id", "in", chunk).execute();
      await insertRows(tx, pack, new Map(rows.map((row) => [row.asset_id, row.row_no])));
    }
  });
}

async function listAssetIds({ db }: Context, packId: string): Promise<readonly string[]> {
  const assets = db.selectFrom("assets").select("id").where("pack_id", "=", packId);
  return (await assets.orderBy("id").execute()).map((asset) => asset.id);
}

/** What every asset of a pack is found by. */
interface PackWords {
  readonly id: string;
  readonly words: string;
  readonly tags: readonly string[];
}

async function loadPackWords(ctx: Context, id: string): Promise<PackWords> {
  const { name, collection, vendor } = await ctx.db
    .selectFrom("packs")
    .leftJoin("collections", "collections.id", "packs.collection_id")
    .leftJoin("vendors", "vendors.id", "packs.vendor_id")
    .select(["packs.name", "collections.name as collection", "vendors.name as vendor"])
    .where("packs.id", "=", id)
    .executeTakeFirstOrThrow();
  const words = searchWords(`${name} ${collection ?? ""} ${vendor ?? ""}`);
  return { id, words, tags: await listPackTags(ctx, id) };
}

/** Writes assets that are not in the index, each with the number that its row gets. */
async function insertRows(
  ctx: Context,
  pack: PackWords,
  rowNumbers: ReadonlyMap<string, number>,
): Promise<void> {
  const ids = [...rowNumbers.keys()];
  const assets = await ctx.db
    .selectFrom("assets")
    .innerJoin("packs", "packs.id", "assets.pack_id")
    .select([
      "assets.id",
      "assets.name",
      "assets.kind",
      "assets.description",
      "assets.status",
      "assets.primary_file_id",
      APPLIED_LICENSE_ID.as("license_id"),
      APPLIED_LICENSE_STATE.as("license_state"),
    ])
    .where("assets.id", "in", ids)
    .orderBy("assets.id")
    .execute();
  const files = await listFilesByAsset(ctx, ids);
  const tags = await listTagsByAsset(ctx, ids);
  const stamp = auditStamp(ctx);
  const rows = assets.map((asset) => {
    const members = files.get(asset.id) ?? [];
    const preview = choosePreviewFile(
      members.map(({ id, path }) => ({ path, isPrimary: id === asset.primary_file_id })),
    );
    const row_no = rowNumbers.get(asset.id);
    if (row_no === undefined) throw new Error(`The asset "${asset.id}" has no row in the index.`);
    return {
      facts: {
        row_no,
        id: ctx.newId(),
        asset_id: asset.id,
        pack_id: pack.id,
        kind: asset.kind,
        status: asset.status,
        license_id: asset.license_id,
        license_state: asset.license_state,
        name_key: naturalSortKey(asset.name),
        has_preview: preview === null ? 0 : 1,
        ...stamp,
      },
      text: {
        rowid: row_no,
        name: searchWords(asset.name),
        tags: searchWords([...(tags.get(asset.id) ?? []), ...pack.tags].join(" ")),
        description: searchWords(asset.description ?? ""),
        pack: pack.words,
        paths: searchWordsOfPaths(members.map((file) => file.path)),
      },
    };
  });
  await ctx.db
    .insertInto("asset_search")
    .values(rows.map((row) => row.facts))
    .execute();
  await ctx.db
    .insertInto("assets_fts")
    .values(rows.map((row) => row.text))
    .execute();
  await tidyWords(ctx);
}

/**
 * Joins parts of the index of words, because a search has to look into each of them. SQLite does
 * not do it by itself (see the migration for editing), so everything that writes words ends here.
 */
async function tidyWords({ db }: Context): Promise<void> {
  const join = sql`
    INSERT INTO assets_fts (assets_fts, rank) VALUES ('merge', ${sql.lit(PAGES_PER_STEP)})
  `;
  let before = await countChanges(db);
  for (let step = 0; step < STEPS_PER_WRITE; step += 1) {
    await join.execute(db);
    const after = await countChanges(db);
    // The statement itself counts as one, so this one found nothing to join.
    if (after - before < 2) return;
    before = after;
  }
}

async function countChanges(db: Context["db"]): Promise<number> {
  const { rows } = await sql<{ count: number }>`SELECT total_changes() AS count`.execute(db);
  return rows[0]?.count ?? 0;
}

async function nextRowNumber(ctx: Context): Promise<number> {
  const { last } = await ctx.db
    .selectFrom("asset_search")
    .select((eb) => eb.fn.max("row_no").as("last"))
    .executeTakeFirstOrThrow();
  return (last ?? 0) + 1;
}

interface MemberFile {
  readonly id: string;
  readonly path: string;
}

async function listFilesByAsset(
  ctx: Context,
  assetIds: readonly string[],
): Promise<ReadonlyMap<string | null, readonly MemberFile[]>> {
  const rows = await ctx.db
    .selectFrom("files")
    .select(["id", "asset_id", "rel_path as path"])
    .where("asset_id", "in", assetIds)
    .orderBy("rel_path")
    .execute();
  return Map.groupBy(rows, (row) => row.asset_id);
}

async function listTagsByAsset(
  ctx: Context,
  assetIds: readonly string[],
): Promise<ReadonlyMap<string, readonly string[]>> {
  const rows = await ctx.db
    .selectFrom("asset_tags")
    .innerJoin("tags", "tags.id", "asset_tags.tag_id")
    .select(["asset_tags.asset_id as id", "tags.name"])
    .where("asset_tags.asset_id", "in", assetIds)
    .orderBy("tags.name")
    .execute();
  return new Map(
    [...Map.groupBy(rows, (row) => row.id)].map(([id, own]) => [id, own.map(({ name }) => name)]),
  );
}

async function listPackTags(ctx: Context, packId: string): Promise<readonly string[]> {
  const rows = await ctx.db
    .selectFrom("pack_tags")
    .innerJoin("tags", "tags.id", "pack_tags.tag_id")
    .select("tags.name")
    .where("pack_tags.pack_id", "=", packId)
    .orderBy("tags.name")
    .execute();
  return rows.map((row) => row.name);
}
