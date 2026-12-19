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
const SEARCH_INDEX_VERSION = 3;

/** Few, because no request is answered while one statement changes all of their assets. */
const PACKS_PER_UPDATE = 20;

/** The license that applies to an asset, its own or else its pack's (spec §7). */
const APPLIED_LICENSE_ID = sql<string | null>`coalesce(assets.license_id, packs.license_id)`;
/** Its state there. */
const APPLIED_LICENSE_STATE = sql<string>`coalesce(
  CASE WHEN assets.license_id IS NULL THEN packs.license_state ELSE assets.license_state END,
  'unknown'
)`;

/**
 * Makes the index of a pack equal to what the library says about it. Whoever changes a pack's
 * name, collection, assets, files, tags, licenses or statuses calls this once, as the last step of
 * the same transaction, so that nobody finds a pack that is half indexed. It writes every asset of
 * the pack again, so a change of many things calls it once and not after each.
 */
export async function refreshPackSearch(ctx: Context, packId: string): Promise<void> {
  await inTransaction(ctx, async (tx) => {
    await removePack(tx, packId);
    await indexPack(tx, packId);
  });
}

/**
 * Makes the licenses and their states in the index right again for these packs. A change of licenses
 * and nothing else calls this in its transaction instead of `refreshPackSearch`, because it can be
 * about many packs, and the text of all their assets stays the same.
 */
export async function refreshLicenses(ctx: Context, packIds: readonly string[]): Promise<void> {
  const { updated_at, updated_by } = touchStamp(ctx);
  for (const chunk of inChunks(packIds, PACKS_PER_UPDATE)) {
    await sql`
      UPDATE asset_search
      SET license_id = applied.license_id, license_state = applied.state,
        updated_at = ${updated_at}, updated_by = ${updated_by}
      FROM (
        SELECT assets.id, ${APPLIED_LICENSE_ID} AS license_id, ${APPLIED_LICENSE_STATE} AS state
        FROM assets JOIN packs ON packs.id = assets.pack_id
        WHERE assets.pack_id IN (${sql.join(chunk)})
      ) AS applied
      WHERE asset_search.asset_id = applied.id AND (
        asset_search.license_id IS NOT applied.license_id
        OR asset_search.license_state <> applied.state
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
  const pack = await ctx.db
    .selectFrom("packs")
    .leftJoin("collections", "collections.id", "packs.collection_id")
    .select(["packs.name", "collections.name as collection"])
    .where("packs.id", "=", packId)
    .executeTakeFirstOrThrow();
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
    .where("assets.pack_id", "=", packId)
    .orderBy("assets.id")
    .execute();
  if (assets.length === 0) return;
  const files = await listFilesByAsset(ctx, packId);
  const tags = await listTagsByAsset(ctx, packId);
  const packTags = await listPackTags(ctx, packId);
  const packWords = searchWords(`${pack.name} ${pack.collection ?? ""}`);
  // The rows of a pack are numbered without a gap, so that a search inside it can skip the rest.
  const firstRow = await nextRowNumber(ctx);
  const stamp = auditStamp(ctx);

  let rowNo = firstRow;
  for (const chunk of inChunks(assets)) {
    const rows = chunk.map((asset) => {
      const members = files.get(asset.id) ?? [];
      const preview = choosePreviewFile(
        members.map(({ id, path }) => ({ path, isPrimary: id === asset.primary_file_id })),
      );
      const row_no = rowNo;
      rowNo += 1;
      return {
        facts: {
          row_no,
          id: ctx.newId(),
          asset_id: asset.id,
          pack_id: packId,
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
          tags: searchWords([...(tags.get(asset.id) ?? []), ...packTags].join(" ")),
          description: searchWords(asset.description ?? ""),
          pack: packWords,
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
  }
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
  packId: string,
): Promise<ReadonlyMap<string | null, readonly MemberFile[]>> {
  const rows = await ctx.db
    .selectFrom("files")
    .select(["id", "asset_id", "rel_path as path"])
    .where("pack_id", "=", packId)
    .orderBy("rel_path")
    .execute();
  return Map.groupBy(rows, (row) => row.asset_id);
}

async function listTagsByAsset(
  ctx: Context,
  packId: string,
): Promise<ReadonlyMap<string, readonly string[]>> {
  const rows = await ctx.db
    .selectFrom("assets")
    .innerJoin("asset_tags", "asset_tags.asset_id", "assets.id")
    .innerJoin("tags", "tags.id", "asset_tags.tag_id")
    .select(["assets.id", "tags.name"])
    .where("assets.pack_id", "=", packId)
    .orderBy("tags.name")
    .execute();
  const names = new Map<string, string[]>();
  for (const { id, name } of rows) {
    const list = names.get(id);
    if (list) list.push(name);
    else names.set(id, [name]);
  }
  return names;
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
