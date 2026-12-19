import { sql } from "kysely";

import { assertHuman, auditStamp, type Context, touchStamp } from "../context.ts";
import { inTransaction } from "../db/database.ts";
import { foldName } from "../rules/words.ts";
import { inChunks } from "./chunks.ts";
import { assertSeen } from "./edits.ts";
import { EditConflictError, NameTakenError, NotFoundError } from "./errors.ts";
import {
  dropFormerName,
  findByFormerName,
  forgetFormerNames,
  keepFormerName,
  passFormerNames,
} from "./former-names.ts";
import { revisionOf } from "./revision.ts";
import { refreshAssetSearch } from "./search-index.ts";
import { findFreeSlug } from "./slugs.ts";

interface CollectionMatch {
  /** Null when the collection does not exist yet. */
  readonly id: string | null;
  readonly slug: string;
}

/**
 * Finds a collection by its name, ignoring case and spacing, or by one that it had before, or says
 * which slug a new one with that name would get. An import needs that slug for its folder before it
 * may write any rows.
 */
export async function findCollection(ctx: Context, name: string): Promise<CollectionMatch> {
  const rows = await listCollections(ctx);
  const key = foldName(name);
  const formerId = await findByFormerName(ctx, "collection", name);
  const existing =
    rows.find((row) => foldName(row.name) === key) ?? rows.find((row) => row.id === formerId);
  if (existing) return existing;
  return { id: null, slug: await chooseSlug(rows, name) };
}

function listCollections({ db }: Context) {
  return db.selectFrom("collections").select(["id", "name", "slug"]).orderBy("id").execute();
}

function chooseSlug(others: readonly { readonly slug: string }[], name: string): Promise<string> {
  const slugs = new Set(others.map((row) => row.slug));
  return findFreeSlug(name, async (slug) => slugs.has(slug));
}

/**
 * Puts a pack into the collection with this name, and creates it if needed. Without a name the pack
 * is in none. Nothing moves on disk. A collection that loses its last pack is gone (AC-D13).
 */
export async function assignCollection(
  ctx: Context,
  packId: string,
  name: string | null,
): Promise<void> {
  const pack = await ctx.db
    .selectFrom("packs")
    .select("collection_id as collectionId")
    .where("id", "=", packId)
    .executeTakeFirstOrThrow();
  const id = name === null ? null : await ensureCollection(ctx, name);
  if (id === pack.collectionId) return;
  await ctx.db
    .updateTable("packs")
    // Raised here and by no trigger, because merging collections is no change of it (spec §10).
    .set((eb) => ({
      collection_id: id,
      revision: eb("revision", "+", 1),
      ...touchStamp(ctx),
    }))
    .where("id", "=", packId)
    .execute();
  if (pack.collectionId !== null) await removeIfEmpty(ctx, pack.collectionId);
}

async function ensureCollection(ctx: Context, name: string): Promise<string> {
  const { id: existingId, slug } = await findCollection(ctx, name);
  if (existingId !== null) return existingId;
  const id = ctx.newId();
  await ctx.db
    .insertInto("collections")
    .values({ id, name, slug, ...auditStamp(ctx) })
    .execute();
  await dropFormerName(ctx, "collection", name);
  return id;
}

async function removeIfEmpty(ctx: Context, id: string): Promise<void> {
  const isUsed = ctx.db.selectFrom("packs").select("id").where("collection_id", "=", id);
  if (await isUsed.executeTakeFirst()) return;
  await ctx.db.deleteFrom("collections").where("id", "=", id).execute();
  await forgetFormerNames(ctx, "collection", id);
}

/** A collection or a tag, with what a change of it reaches. */
export interface NamedGroup {
  readonly id: string;
  readonly name: string;
  readonly packs: number;
  /** Those that a filter by it finds. */
  readonly assets: number;
  /** A change names the one that the person saw. */
  readonly revision: string;
}

/** What a person wants to call a collection or a tag. */
export interface Renaming {
  readonly id: string;
  readonly revision: string;
  readonly name: string;
  /** The one that has the name already, to put both together instead of refusing that. */
  readonly mergeInto?: string | undefined;
}

/** A merge is only with the one that the person saw under that name (AC-D10). */
export function assertMergeable(
  entity: "collection" | "tag",
  { name, mergeInto }: Pick<Renaming, "name" | "mergeInto">,
  target: { readonly id: string; readonly name: string } | null,
): void {
  if (target !== null && target.id !== mergeInto) throw new NameTakenError(entity, name, target);
  if (target === null && mergeInto !== undefined) {
    throw new EditConflictError(
      `No other ${entity} is called "${name}" any more, so nothing was merged. Look at it again.`,
    );
  }
}

async function getCollectionRow({ db }: Context, id: string) {
  const query = db.selectFrom("collections").select(["id", "name", "slug"]).where("id", "=", id);
  const row = await query.executeTakeFirst();
  if (!row) throw new NotFoundError("collection", id);
  return { ...row, revision: revisionOf([row.id, row.name]) };
}

export async function getCollection(ctx: Context, id: string): Promise<NamedGroup> {
  const { name, revision } = await getCollectionRow(ctx, id);
  const { rows } = await sql<{ packs: number; assets: number }>`
    SELECT
      (SELECT count(*) FROM packs WHERE collection_id = ${id}) AS packs,
      (SELECT count(*) FROM packs CROSS JOIN asset_search AS s ON s.pack_id = packs.id
       WHERE packs.collection_id = ${id} AND s.status <> 'ignored') AS assets
  `.execute(ctx.db);
  return { id, name, packs: rows[0]?.packs ?? 0, assets: rows[0]?.assets ?? 0, revision };
}

/**
 * Renames a collection, or merges it into the one that has the name already. Returns the id of the
 * one that has its packs now. No folder moves (AC-D13).
 */
export async function renameCollection(
  ctx: Context,
  { id, revision, name, mergeInto }: Renaming,
): Promise<string> {
  assertHuman(ctx, "rename a collection");
  return inTransaction(ctx, async (tx) => {
    const collection = await getCollectionRow(tx, id);
    assertSeen(`The collection "${collection.name}"`, collection.revision, revision);
    if (name === collection.name) return id;
    const others = (await listCollections(tx)).filter((row) => row.id !== id);
    const target = others.find((row) => foldName(row.name) === foldName(name)) ?? null;
    assertMergeable("collection", { name, mergeInto }, target);
    const packs = await tx.db
      .selectFrom("packs")
      .select("id")
      .where("collection_id", "=", id)
      .orderBy("id")
      .execute();
    const packIds = packs.map((pack) => pack.id);

    if (target) {
      for (const chunk of inChunks(packIds)) {
        await tx.db
          .updateTable("packs")
          .set({ collection_id: target.id, ...touchStamp(tx) })
          .where("id", "in", chunk)
          .execute();
      }
      await tx.db.deleteFrom("collections").where("id", "=", id).execute();
      await passFormerNames(tx, "collection", [id], target.id);
      await keepFormerName(tx, "collection", collection.name, target.id);
    } else {
      const slug = await chooseSlug(others, name);
      await tx.db
        .updateTable("collections")
        .set({ name, slug, ...touchStamp(tx) })
        .where("id", "=", id)
        .execute();
      await keepFormerName(tx, "collection", collection.name, id);
      await dropFormerName(tx, "collection", name);
    }
    for (const packId of packIds) await refreshAssetSearch(tx, packId);
    const keptId = target?.id ?? id;
    await tx.events.record(tx, {
      type: target ? "collection.merged" : "collection.renamed",
      entity: "collection",
      entityId: keptId,
      payload: {
        fields: ["name"],
        from: { id, name: collection.name },
        to: target?.name ?? name,
        packs: packIds.length,
      },
    });
    return keptId;
  });
}
