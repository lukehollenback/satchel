import { auditStamp, type Context, touchStamp } from "../context.ts";
import { foldName } from "../rules/words.ts";
import { findFreeSlug } from "./slugs.ts";

interface CollectionMatch {
  /** Null when the collection does not exist yet. */
  readonly id: string | null;
  readonly slug: string;
}

/**
 * Finds a collection by its name, ignoring case and spacing, or says which slug a new one with
 * that name would get. An import needs that slug for its folder before it may write any rows.
 */
export async function findCollection(ctx: Context, name: string): Promise<CollectionMatch> {
  const rows = await ctx.db
    .selectFrom("collections")
    .select(["id", "name", "slug"])
    .orderBy("id")
    .execute();
  const key = foldName(name);
  const existing = rows.find((row) => foldName(row.name) === key);
  if (existing) return existing;
  const slugs = new Set(rows.map((row) => row.slug));
  return { id: null, slug: await findFreeSlug(name, async (slug) => slugs.has(slug)) };
}

/** Puts a pack into the collection with this name, and creates it if needed. Nothing moves on disk. */
export async function assignCollection(ctx: Context, packId: string, name: string): Promise<void> {
  const found = await findCollection(ctx, name);
  const id = found.id ?? ctx.newId();
  if (found.id === null) {
    await ctx.db
      .insertInto("collections")
      .values({ id, name, slug: found.slug, ...auditStamp(ctx) })
      .execute();
  }
  await ctx.db
    .updateTable("packs")
    .set({ collection_id: id, ...touchStamp(ctx) })
    .where("id", "=", packId)
    .execute();
}
