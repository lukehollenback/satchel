import { sql } from "kysely";

import { type ActorSource, assertHuman, type Context, touchStamp } from "../context.ts";
import { inTransaction } from "../db/database.ts";
import { formatCount } from "../format.ts";
import { foldName } from "../rules/words.ts";
import { inChunks } from "./chunks.ts";
import type { NamedGroup, Renaming } from "./collections.ts";
import { assertSeen } from "./edits.ts";
import { EditConflictError, NameTakenError, NotFoundError } from "./errors.ts";
import { dropFormerName, keepFormerName, passFormerNames } from "./former-names.ts";
import { revisionOf } from "./revision.ts";
import { refreshAssetSearch } from "./search-index.ts";
import { countAny } from "./tags.ts";

// How a person renames, merges and removes tags for the whole library (spec §3.1). Everything that
// has the tag changes in one transaction. That can be most of the library, so it takes many short
// statements, and other requests are answered between them (AC-D12).

/** Tags that differ only in case, spacing or category are one, with the name of the oldest. */
interface TagGroup {
  readonly id: string;
  readonly name: string;
  /** All of them, that of the group first. */
  readonly ids: readonly string[];
  readonly revision: string;
}

async function findGroups({ db }: Context): Promise<readonly TagGroup[]> {
  const rows = await db.selectFrom("tags").select(["id", "name"]).orderBy("id").execute();
  return [...Map.groupBy(rows, (row) => foldName(row.name)).values()].flatMap((same) => {
    const [first] = same;
    if (!first) return [];
    const { id, name } = first;
    return [{ id, name, ids: same.map((row) => row.id), revision: revisionOf([id, name]) }];
  });
}

/** The tag that a page named. One that nothing has is as good as gone. */
async function loadGroup(ctx: Context, id: string): Promise<TagGroup> {
  const group = (await findGroups(ctx)).find(({ ids }) => ids.includes(id));
  if (!group || !(await isUsed(ctx, group))) throw new NotFoundError("tag", id);
  return group;
}

async function isUsed(ctx: Context, { ids }: TagGroup): Promise<boolean> {
  const { rows } = await sql`
    SELECT 1 FROM pack_tags WHERE tag_id IN (${sql.join(ids)})
    UNION ALL SELECT 1 FROM asset_tags WHERE tag_id IN (${sql.join(ids)})
    LIMIT 1
  `.execute(ctx.db);
  return rows.length > 0;
}

/** The tag with a name, without regard to case and spacing, or else the one that had it before. */
export async function getTagNamed(ctx: Context, name: string): Promise<NamedGroup> {
  const key = foldName(name);
  const groups = await findGroups(ctx);
  const former = await ctx.db
    .selectFrom("former_names")
    .select("target_id")
    .where("entity", "=", "tag")
    .where("name_key", "=", key)
    .executeTakeFirst();
  const group =
    groups.find((candidate) => foldName(candidate.name) === key) ??
    groups.find(({ ids }) => ids.includes(former?.target_id ?? ""));
  if (!group || !(await isUsed(ctx, group))) throw new NotFoundError("tag", name);
  const { rows } = await sql<{ count: number }>`
    SELECT count(*) AS count FROM (
      SELECT pack_id FROM pack_tags WHERE tag_id IN (${sql.join(group.ids)})
      UNION
      SELECT assets.pack_id FROM asset_tags CROSS JOIN assets ON assets.id = asset_tags.asset_id
      WHERE asset_tags.tag_id IN (${sql.join(group.ids)})
    )
  `.execute(ctx.db);
  return {
    id: group.id,
    name: group.name,
    packs: rows[0]?.count ?? 0,
    assets: await countAny(ctx, group.ids),
    revision: group.revision,
  };
}

/**
 * Renames a tag, or merges it into the one that has the name already. Returns the id of the one
 * that is left. Whatever had both has it once, as a person's when a person gave either.
 */
export async function renameTag(
  ctx: Context,
  { id: shownId, revision, name, merge = false }: Renaming,
): Promise<string> {
  assertHuman(ctx, "rename a tag");
  return inTransaction(ctx, async (tx) => {
    const tag = await loadGroup(tx, shownId);
    assertSeen(`The tag "${tag.name}"`, tag.revision, revision);
    if (name === tag.name) return tag.id;
    const key = foldName(name);
    const holder = (await findGroups(tx)).find(
      (group) => group.id !== tag.id && foldName(group.name) === key,
    );
    const target = holder && (await isUsed(tx, holder)) ? holder : null;
    if (target && !merge) throw new NameTakenError("tag", name, target);
    const keptId = target?.id ?? tag.id;
    if (holder && !target) {
      // A name that nothing has any more is free, and what led to it leads to this tag now.
      await removeTagRows(tx, holder.ids);
      await passFormerNames(tx, "tag", holder.ids, keptId);
    }

    const reached = await listReached(tx, tag.ids);
    const goneIds = tag.ids.filter((id) => id !== keptId);
    if (goneIds.length > 0) {
      await moveUses(tx, "pack", goneIds, keptId);
      await moveUses(tx, "asset", goneIds, keptId);
      await removeTagRows(tx, goneIds);
      await passFormerNames(tx, "tag", goneIds, keptId);
    }
    await keepFormerName(tx, "tag", tag.name, keptId);
    if (!target) {
      await tx.db
        .updateTable("tags")
        .set({ name, ...touchStamp(tx) })
        .where("id", "=", keptId)
        .execute();
      await dropFormerName(tx, "tag", name);
    }
    await refreshReached(tx, reached);
    await tx.events.record(tx, {
      type: target ? "tag.merged" : "tag.renamed",
      entity: "tag",
      entityId: keptId,
      payload: {
        fields: ["name"],
        from: { id: tag.id, name: tag.name },
        to: target?.name ?? name,
        packs: reached.size,
      },
    });
    return keptId;
  });
}

/**
 * Takes a tag away from every pack and asset that has it. No sidecar brings it back (AC-D14), so
 * it is refused when `count` is not the number of assets that have it now (AC-D22).
 */
export async function removeTag(
  ctx: Context,
  { id, revision, count }: Pick<Renaming, "id" | "revision"> & { readonly count: number },
): Promise<void> {
  assertHuman(ctx, "remove a tag");
  await inTransaction(ctx, async (tx) => {
    const tag = await loadGroup(tx, id);
    assertSeen(`The tag "${tag.name}"`, tag.revision, revision);
    const present = await countAny(tx, tag.ids);
    if (present !== count) {
      throw new EditConflictError(
        `The tag "${tag.name}" is on ${formatCount(present, "asset")} now and not on ${count}, so it was not removed. Look at it again.`,
      );
    }
    const reached = await listReached(tx, tag.ids);
    for (const table of ["pack_tags", "asset_tags"] as const) {
      for (;;) {
        const uses = await listUses(tx, table, tag.ids);
        if (uses.length === 0) break;
        const ids = uses.map((use) => use.id);
        await tx.db.deleteFrom(table).where("id", "in", ids).execute();
      }
    }
    await removeTagRows(tx, tag.ids);
    await passFormerNames(tx, "tag", tag.ids, null);
    await keepFormerName(tx, "tag", tag.name, null);
    await refreshReached(tx, reached);
    await tx.events.record(tx, {
      type: "tag.removed",
      entity: "tag",
      entityId: tag.id,
      payload: { name: tag.name, packs: reached.size },
    });
  });
}

async function removeTagRows({ db }: Context, ids: readonly string[]): Promise<void> {
  await db.deleteFrom("tags").where("id", "in", ids).execute();
}

/** The packs that a change of a tag reaches, each with its assets, or undefined for all of them. */
type Reached = ReadonlyMap<string, readonly string[] | undefined>;

async function listReached({ db }: Context, tagIds: readonly string[]): Promise<Reached> {
  const assets = await db
    .selectFrom("asset_tags")
    .innerJoin("assets", "assets.id", "asset_tags.asset_id")
    .select(["assets.id", "assets.pack_id as packId"])
    .distinct()
    .where("asset_tags.tag_id", "in", tagIds)
    .execute();
  const packs = await db
    .selectFrom("pack_tags")
    .select("pack_id as packId")
    .distinct()
    .where("tag_id", "in", tagIds)
    .execute();
  return new Map<string, readonly string[] | undefined>([
    ...[...Map.groupBy(assets, (asset) => asset.packId)].map(
      ([packId, own]) => [packId, own.map((asset) => asset.id)] as const,
    ),
    ...packs.map(({ packId }) => [packId, undefined] as const),
  ]);
}

async function refreshReached(ctx: Context, reached: Reached): Promise<void> {
  for (const [packId, assetIds] of reached) await refreshAssetSearch(ctx, packId, assetIds);
}

interface TagUse {
  readonly id: string;
  readonly ownerId: string;
  readonly tagId: string;
  readonly source: ActorSource;
}

const USES_PER_STEP = 500;

/** Some of the records that a pack or an asset has one of these tags. */
async function listUses(
  { db }: Context,
  table: "pack_tags" | "asset_tags",
  tagIds: readonly string[],
  ownerIds?: readonly string[],
): Promise<readonly TagUse[]> {
  const owner = sql.ref(table === "pack_tags" ? "pack_id" : "asset_id");
  const isWanted = ownerIds ? sql`${owner} IN (${sql.join(ownerIds)})` : sql`TRUE`;
  const { rows } = await sql<TagUse>`
    SELECT id, ${owner} AS "ownerId", tag_id AS "tagId", source FROM ${sql.table(table)}
    WHERE tag_id IN (${sql.join(tagIds)}) AND ${isWanted}
    LIMIT ${ownerIds ? -1 : USES_PER_STEP}
  `.execute(db);
  return rows;
}

/**
 * Lets everything that has one of some tags have another one instead. Of several records for the
 * same pack or asset, a person's is kept, and then that of the tag that stays.
 */
async function moveUses(
  ctx: Context,
  entity: "pack" | "asset",
  fromIds: readonly string[],
  toId: string,
): Promise<void> {
  const table = entity === "pack" ? "pack_tags" : "asset_tags";
  for (;;) {
    const some = await listUses(ctx, table, fromIds);
    if (some.length === 0) return;
    const ownerIds = [...new Set(some.map((use) => use.ownerId))];
    const all = await listUses(ctx, table, [toId, ...fromIds], ownerIds);
    const rankOf = (use: TagUse): number =>
      (use.source === "human" ? 0 : 2) + (use.tagId === toId ? 0 : 1);
    const kept = [...Map.groupBy(all, (use) => use.ownerId).values()].map((uses) =>
      uses.reduce((best, use) => (rankOf(use) < rankOf(best) ? use : best)),
    );
    const keptIds = new Set(kept.map((use) => use.id));
    const stale = all.filter((use) => !keptIds.has(use.id)).map((use) => use.id);
    for (const chunk of inChunks(stale)) {
      await ctx.db.deleteFrom(table).where("id", "in", chunk).execute();
    }
    const moved = kept.filter((use) => use.tagId !== toId).map((use) => use.id);
    if (moved.length === 0) continue;
    await ctx.db
      .updateTable(table)
      .set({ tag_id: toId, ...touchStamp(ctx) })
      .where("id", "in", moved)
      .execute();
  }
}
