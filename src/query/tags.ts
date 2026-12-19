import { sql } from "kysely";

import { type ActorSource, auditStamp, type Context } from "../context.ts";
import { foldName } from "../rules/words.ts";
import { inChunks } from "./chunks.ts";

export interface TagAssignment {
  /** The pack or asset. */
  readonly id: string;
  readonly tags: readonly string[];
  readonly source: ActorSource;
  readonly confidence: number | null;
}

/** Gives packs or assets new tags in place of their old ones. Tags from a person stay. */
export async function replaceTags(
  ctx: Context,
  entity: "pack" | "asset",
  assignments: readonly TagAssignment[],
): Promise<void> {
  if (assignments.length === 0) return;
  const idOf = await ensureTags(
    ctx,
    assignments.flatMap((assignment) => assignment.tags),
  );
  const stamp = auditStamp(ctx);
  const rows = assignments.flatMap(({ id, tags, source, confidence }) =>
    [...new Set(tags.map(idOf))].map((tagId) => ({
      id: ctx.newId(),
      entityId: id,
      tag_id: tagId,
      source,
      confidence,
      ...stamp,
    })),
  );
  for (const chunk of inChunks(assignments.map((assignment) => assignment.id))) {
    const remove =
      entity === "pack"
        ? ctx.db.deleteFrom("pack_tags").where("pack_id", "in", chunk)
        : ctx.db.deleteFrom("asset_tags").where("asset_id", "in", chunk);
    await remove.where("source", "!=", "human").execute();
  }
  for (const chunk of inChunks(rows)) {
    // A tag that a person gave is still there, and it is theirs.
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

/** Gives the id of each of these tags by its name, after adding those that the vocabulary lacks. */
export async function ensureTags(
  ctx: Context,
  names: readonly string[],
): Promise<(name: string) => string> {
  const rows = await ctx.db.selectFrom("tags").select(["id", "name"]).orderBy("id").execute();
  // The oldest tag wins when two differ only in case, spacing or category.
  const ids = new Map(rows.reverse().map((row) => [foldName(row.name), row.id]));
  const added: { id: string; name: string }[] = [];
  for (const name of names) {
    const key = foldName(name);
    if (ids.has(key)) continue;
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
  return (name) => ids.get(foldName(name)) ?? "";
}

export interface TagSuggestion {
  readonly name: string;
  /** How many assets a filter by this tag finds. */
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
async function countAny(ctx: Context, tagIds: readonly string[]): Promise<number> {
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
