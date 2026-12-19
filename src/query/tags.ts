import { sql } from "kysely";

import {
  type ActorSource,
  type AuditStamp,
  assertHuman,
  auditStamp,
  type Context,
} from "../context.ts";
import { foldName } from "../rules/words.ts";
import { inChunks } from "./chunks.ts";
import { findDecided, recordProvenance } from "./fields.ts";
import { dropFormerName, listFormerNames } from "./former-names.ts";

export interface TagAssignment {
  /** The pack or asset. */
  readonly id: string;
  readonly tags: readonly string[];
  readonly source: ActorSource;
  readonly confidence: number | null;
}

/**
 * Gives packs or assets new tags in place of their old ones. Tags from a person stay, and nobody
 * else changes a list that a person edited (AC-D4).
 */
export async function replaceTags(
  ctx: Context,
  entity: "pack" | "asset",
  wanted: readonly TagAssignment[],
): Promise<void> {
  const ids = wanted.map((assignment) => assignment.id);
  const decided =
    ctx.actor.source === "human" ? new Set() : await findDecided(ctx, entity, ids, "tags");
  const assignments = wanted.filter(({ id }) => !decided.has(id));
  if (assignments.length === 0) return;
  const idOf = await ensureTags(
    ctx,
    assignments.flatMap((assignment) => assignment.tags),
  );
  const stamp = auditStamp(ctx);
  const rows = assignments.flatMap(({ id, tags, source, confidence }) => {
    const own = new Set(tags.map(idOf).filter((tagId) => tagId !== null));
    return [...own].map((tagId) => ({
      id: ctx.newId(),
      entityId: id,
      tag_id: tagId,
      source,
      confidence,
      ...stamp,
    }));
  });
  // One that is given again as it was stays, so it is no change of the pack (AC-R8).
  const keyOf = (row: TagUse) =>
    JSON.stringify([row.entityId, row.tag_id, row.source, row.confidence]);
  const given = new Set(rows.map(keyOf));
  const removed: string[] = [];
  for (const chunk of inChunks(assignments.map((assignment) => assignment.id))) {
    const present =
      entity === "pack"
        ? ctx.db
            .selectFrom("pack_tags")
            .select(["id", "pack_id as entityId", "tag_id", "source", "confidence"])
            .where("pack_id", "in", chunk)
            .where("source", "!=", "human")
        : ctx.db
            .selectFrom("asset_tags")
            .select(["id", "asset_id as entityId", "tag_id", "source", "confidence"])
            .where("asset_id", "in", chunk)
            .where("source", "!=", "human");
    for (const row of await present.execute()) if (!given.has(keyOf(row))) removed.push(row.id);
  }
  await removeTagRows(ctx, entity, removed);
  await insertTagRows(ctx, entity, rows);
}

async function removeTagRows(
  ctx: Context,
  entity: "pack" | "asset",
  ids: readonly string[],
): Promise<void> {
  const table = entity === "pack" ? "pack_tags" : "asset_tags";
  for (const chunk of inChunks(ids)) {
    await ctx.db.deleteFrom(table).where("id", "in", chunk).execute();
  }
}

/** A tag of a pack or an asset, and who gave it. */
interface TagUse {
  readonly id: string;
  readonly entityId: string;
  readonly tag_id: string;
  readonly source: string;
  readonly confidence: number | null;
}

interface NewTagRow extends TagUse, AuditStamp {
  readonly source: ActorSource;
}

/** A tag that is there already stays as it is, with the record of who gave it. */
async function insertTagRows(
  ctx: Context,
  entity: "pack" | "asset",
  rows: readonly NewTagRow[],
): Promise<void> {
  for (const chunk of inChunks(rows)) {
    if (entity === "pack") {
      await ctx.db
        .insertInto("pack_tags")
        .values(chunk.map(({ entityId, ...row }) => ({ ...row, pack_id: entityId })))
        .onConflict((conflict) => conflict.doNothing())
        .execute();
    } else {
      await ctx.db
        .insertInto("asset_tags")
        .values(chunk.map(({ entityId, ...row }) => ({ ...row, asset_id: entityId })))
        .onConflict((conflict) => conflict.doNothing())
        .execute();
    }
  }
}

/**
 * Makes these names all the tags that a pack or an asset has itself, because a person said so
 * (spec §3.1). One that it has already keeps the record of who gave it.
 */
export async function editTags(
  ctx: Context,
  entity: "pack" | "asset",
  id: string,
  names: readonly string[],
): Promise<void> {
  const wanted = new Set(names.map(foldName));
  const rows =
    entity === "pack"
      ? await ctx.db
          .selectFrom("pack_tags")
          .innerJoin("tags", "tags.id", "pack_tags.tag_id")
          .select(["pack_tags.id", "tags.name"])
          .where("pack_tags.pack_id", "=", id)
          .execute()
      : await ctx.db
          .selectFrom("asset_tags")
          .innerJoin("tags", "tags.id", "asset_tags.tag_id")
          .select(["asset_tags.id", "tags.name"])
          .where("asset_tags.asset_id", "=", id)
          .execute();
  const removed = rows.filter((row) => !wanted.has(foldName(row.name))).map((row) => row.id);
  await removeTagRows(ctx, entity, removed);
  const present = new Set(rows.map((row) => foldName(row.name)));
  const added = names.filter((name) => !present.has(foldName(name)));
  const idOf = await ensureTags(ctx, added);
  const stamp = auditStamp(ctx);
  const { source } = ctx.actor;
  await insertTagRows(
    ctx,
    entity,
    added.flatMap((name) => {
      const tagId = idOf(name);
      const row = { id: ctx.newId(), entityId: id, source, confidence: null, ...stamp };
      return tagId === null ? [] : [{ ...row, tag_id: tagId }];
    }),
  );
  await recordProvenance(ctx, entity, [id], ["tags"]);
}

/**
 * Protects the tags that these packs or assets have themselves as a list, because a person accepted
 * them as they are. Each tag keeps the record of who gave it. Returns those that have tags about
 * which nobody had decided before.
 */
export async function acceptTags(
  ctx: Context,
  entity: "pack" | "asset",
  ids: readonly string[],
): Promise<readonly string[]> {
  assertHuman(ctx, "accept tags");
  const open: string[] = [];
  for (const chunk of inChunks(ids)) {
    const rows =
      entity === "pack"
        ? ctx.db.selectFrom("pack_tags").select("pack_id as id").where("pack_id", "in", chunk)
        : ctx.db.selectFrom("asset_tags").select("asset_id as id").where("asset_id", "in", chunk);
    const tagged = (await rows.distinct().execute()).map((row) => row.id);
    const decided = await findDecided(ctx, entity, tagged, "tags");
    open.push(...tagged.filter((id) => !decided.has(id)));
  }
  await recordProvenance(ctx, entity, open, ["tags"]);
  return open;
}

/**
 * Gives the id of each of these tags by its name, after adding those that the vocabulary lacks. One
 * that a person removed is not added again by anybody else, so it has no id here (AC-D14).
 */
export async function ensureTags(
  ctx: Context,
  names: readonly string[],
): Promise<(name: string) => string | null> {
  const rows = await ctx.db.selectFrom("tags").select(["id", "name"]).orderBy("id").execute();
  // The oldest tag wins when two differ only in case, spacing or category.
  const ids = new Map(rows.reverse().map((row) => [foldName(row.name), row.id]));
  const former = await listFormerNames(ctx, "tag");
  const added: { id: string; name: string }[] = [];
  for (const name of names) {
    const key = foldName(name);
    if (ids.has(key)) continue;
    const meant = former.get(key);
    if (meant !== undefined) {
      if (meant !== null) ids.set(key, meant);
      continue;
    }
    const id = ctx.newId();
    ids.set(key, id);
    added.push({ id, name });
  }
  const stamp = auditStamp(ctx);
  for (const chunk of inChunks(added)) {
    await ctx.db
      .insertInto("tags")
      .values(chunk.map((tag) => ({ ...tag, ...stamp })))
      .execute();
  }
  for (const { name } of added) await dropFormerName(ctx, "tag", name);
  return (name) => ids.get(foldName(name)) ?? null;
}

export interface TagSuggestion {
  readonly name: string;
  /** How many assets a filter by this tag finds, or what has a value of another field. */
  readonly count: number;
}

const MAX_SUGGESTED = 20;

/**
 * The tags that begin with what was typed so far, the most used first. Case and spaces do not
 * count, as in the filter, so tags that differ only in those are one. Unused ones are left out.
 */
export async function suggestTags(ctx: Context, typed: string): Promise<readonly TagSuggestion[]> {
  const start = foldName(typed);
  if (start === "") return [];
  const rows = await ctx.db.selectFrom("tags").select(["id", "name"]).orderBy("id").execute();
  const groups = [...Map.groupBy(rows, (row) => foldName(row.name))]
    .filter(([name]) => name.startsWith(start))
    .map(([, same]) => ({ name: same[0]?.name ?? "", ids: same.map(({ id }) => id) }));
  const counts = await countEach(
    ctx,
    groups.flatMap(({ ids }) => (ids.length === 1 ? ids : [])),
  );
  const found: TagSuggestion[] = [];
  for (const { name, ids } of groups) {
    const count = ids.length === 1 ? (counts.get(ids[0] ?? "") ?? 0) : await countAny(ctx, ids);
    if (count > 0) found.push({ name, count });
  }
  return found
    .sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : 1))
    .slice(0, MAX_SUGGESTED);
}

/** How many assets have each of the tags, themselves or through their pack. */
async function countEach(
  ctx: Context,
  tagIds: readonly string[],
): Promise<ReadonlyMap<string, number>> {
  const counts = new Map<string, number>();
  for (const chunk of inChunks(tagIds)) {
    const given = sql`(${sql.join(chunk)})`;
    const { rows } = await sql<{ tagId: string; count: number }>`
      SELECT pack_tags.tag_id AS "tagId", count(*) AS count
      FROM pack_tags CROSS JOIN asset_search AS s ON s.pack_id = pack_tags.pack_id
      WHERE pack_tags.tag_id IN ${given} AND s.status <> 'ignored'
      GROUP BY pack_tags.tag_id
      UNION ALL
      SELECT asset_tags.tag_id, count(*)
      FROM asset_tags CROSS JOIN asset_search AS s ON s.asset_id = asset_tags.asset_id
      WHERE asset_tags.tag_id IN ${given} AND s.status <> 'ignored' AND NOT EXISTS (
        SELECT 1 FROM pack_tags
        WHERE pack_tags.pack_id = s.pack_id AND pack_tags.tag_id = asset_tags.tag_id
      )
      GROUP BY asset_tags.tag_id
    `.execute(ctx.db);
    for (const { tagId, count } of rows) counts.set(tagId, (counts.get(tagId) ?? 0) + count);
  }
  return counts;
}

/** How many assets have any of a few tags, each asset once. */
export async function countAny(ctx: Context, tagIds: readonly string[]): Promise<number> {
  const given = sql`(${sql.join(tagIds)})`;
  const { rows } = await sql<{ count: number }>`
    SELECT count(*) AS count FROM asset_search AS s
    WHERE s.status <> 'ignored' AND (
      s.pack_id IN (SELECT pack_id FROM pack_tags WHERE tag_id IN ${given})
      OR s.asset_id IN (SELECT asset_id FROM asset_tags WHERE tag_id IN ${given})
    )
  `.execute(ctx.db);
  return rows[0]?.count ?? 0;
}
