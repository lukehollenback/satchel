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
  const tagIds = await ensureTags(
    ctx,
    assignments.flatMap((assignment) => assignment.tags),
  );
  const stamp = auditStamp(ctx);
  const rows = assignments.flatMap(({ id, tags, source, confidence }) =>
    [...new Set(tags.map((tag) => tagIds.get(foldName(tag)) ?? ""))].map((tagId) => ({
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

/** The ids of all tags by folded name, after adding the ones that the vocabulary lacks. */
async function ensureTags(
  ctx: Context,
  names: readonly string[],
): Promise<ReadonlyMap<string, string>> {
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
  return ids;
}
