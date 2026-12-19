import { sql } from "kysely";

import { assertHuman, auditStamp, type Context, touchStamp } from "../context.ts";
import { inTransaction } from "../db/database.ts";
import { sortNaturally } from "../rules/search-words.ts";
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
import type { Named } from "./named.ts";
import { revisionOf } from "./revision.ts";
import { refreshAssetSearch } from "./search-index.ts";
import { findFreeSlug } from "./slugs.ts";

/** What a pack can be in: at most one collection, and from at most one vendor (spec §3.1). */
export const PACK_GROUP_KINDS = ["collection", "vendor"] as const;
export type PackGroupKind = (typeof PACK_GROUP_KINDS)[number];

export const PACK_GROUP_TABLES = { collection: "collections", vendor: "vendors" } as const;
const COLUMNS = { collection: "collection_id", vendor: "vendor_id" } as const;

const MAX_FIRST_PACKS = 20;

interface PackGroupMatch {
  /** Null when there is none with that name yet. */
  readonly id: string | null;
  readonly slug: string;
}

/**
 * Finds a collection or a vendor by its name, ignoring case and spacing, or by one that it had
 * before, or says which slug a new one with that name would get. An import needs that slug for its
 * folder before it may write any rows.
 */
export async function findPackGroup(
  ctx: Context,
  kind: PackGroupKind,
  name: string,
): Promise<PackGroupMatch> {
  const rows = await listPackGroups(ctx, kind);
  const key = foldName(name);
  const formerId = await findByFormerName(ctx, kind, name);
  const existing =
    rows.find((row) => foldName(row.name) === key) ?? rows.find((row) => row.id === formerId);
  if (existing) return existing;
  return { id: null, slug: await chooseSlug(rows, name) };
}

function listPackGroups({ db }: Context, kind: PackGroupKind) {
  const table = PACK_GROUP_TABLES[kind];
  return db.selectFrom(table).select(["id", "name", "slug"]).orderBy("id").execute();
}

function chooseSlug(others: readonly { readonly slug: string }[], name: string): Promise<string> {
  const slugs = new Set(others.map((row) => row.slug));
  return findFreeSlug(name, async (slug) => slugs.has(slug));
}

/**
 * Gives a pack the collection or the vendor with this name, and creates it if needed. Without a
 * name the pack has none. Nothing moves on disk. One that loses its last pack is gone (AC-D13).
 */
export async function assignPackGroup(
  ctx: Context,
  kind: PackGroupKind,
  packId: string,
  name: string | null,
): Promise<void> {
  const column = COLUMNS[kind];
  const pack = await ctx.db
    .selectFrom("packs")
    .select(`${column} as groupId`)
    .where("id", "=", packId)
    .executeTakeFirstOrThrow();
  const id = name === null ? null : await ensurePackGroup(ctx, kind, name);
  if (id === pack.groupId) return;
  await ctx.db
    .updateTable("packs")
    // Raised here and by no trigger, because a merge is no change of the pack (spec §10).
    .set((eb) => ({
      [column]: id,
      revision: eb("revision", "+", 1),
      ...touchStamp(ctx),
    }))
    .where("id", "=", packId)
    .execute();
  if (pack.groupId !== null) await removeIfEmpty(ctx, kind, pack.groupId);
}

async function ensurePackGroup(ctx: Context, kind: PackGroupKind, name: string): Promise<string> {
  const { id: existingId, slug } = await findPackGroup(ctx, kind, name);
  if (existingId !== null) return existingId;
  const id = ctx.newId();
  await ctx.db
    .insertInto(PACK_GROUP_TABLES[kind])
    .values({ id, name, slug, ...auditStamp(ctx) })
    .execute();
  await dropFormerName(ctx, kind, name);
  return id;
}

async function removeIfEmpty(ctx: Context, kind: PackGroupKind, id: string): Promise<void> {
  const isUsed = ctx.db.selectFrom("packs").select("id").where(COLUMNS[kind], "=", id);
  if (await isUsed.executeTakeFirst()) return;
  await ctx.db.deleteFrom(PACK_GROUP_TABLES[kind]).where("id", "=", id).execute();
  await forgetFormerNames(ctx, kind, id);
}

/** A collection, a vendor or a tag, with what a change of it reaches. */
export interface NamedGroup {
  readonly id: string;
  readonly name: string;
  readonly packs: number;
  /** Those that a filter by it finds. */
  readonly assets: number;
  /** A change names the one that the person saw. */
  readonly revision: string;
}

/** A collection or a vendor, with some of its packs to go on to. */
export interface PackGroup extends NamedGroup {
  /** The first ones in the order of their names, each with the assets that a filter by it finds. */
  readonly firstPacks: readonly (Named & { readonly assets: number })[];
}

/** What a person wants to call a collection, a vendor or a tag. */
export interface Renaming {
  readonly id: string;
  readonly revision: string;
  readonly name: string;
  /** The one that has the name already, to put both together instead of refusing that. */
  readonly mergeInto?: string | undefined;
}

/** A merge is only with the one that the person saw under that name (AC-D10). */
export function assertMergeable(
  entity: PackGroupKind | "tag",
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

async function getPackGroupRow({ db }: Context, kind: PackGroupKind, id: string) {
  const query = db
    .selectFrom(PACK_GROUP_TABLES[kind])
    .select(["id", "name", "slug"])
    .where("id", "=", id);
  const row = await query.executeTakeFirst();
  if (!row) throw new NotFoundError(kind, id);
  return { ...row, revision: revisionOf([row.id, row.name]) };
}

export async function getPackGroup(
  ctx: Context,
  kind: PackGroupKind,
  id: string,
): Promise<PackGroup> {
  const { name, revision } = await getPackGroupRow(ctx, kind, id);
  const { rows } = await sql<PackGroup["firstPacks"][number]>`
    SELECT id, name, (
      SELECT count(*) FROM asset_search AS s WHERE s.pack_id = packs.id AND s.status <> 'ignored'
    ) AS assets
    FROM packs WHERE ${sql.ref(COLUMNS[kind])} = ${id} ORDER BY id
  `.execute(ctx.db);
  return {
    id,
    name,
    packs: rows.length,
    assets: rows.reduce((sum, pack) => sum + pack.assets, 0),
    revision,
    firstPacks: sortNaturally(rows, (pack) => pack.name).slice(0, MAX_FIRST_PACKS),
  };
}

/**
 * Renames a collection or a vendor, or merges it into the one that has the name already. Returns
 * the id of the one that has its packs now. No folder moves (AC-D13).
 */
export async function renamePackGroup(
  ctx: Context,
  kind: PackGroupKind,
  { id, revision, name, mergeInto }: Renaming,
): Promise<string> {
  assertHuman(ctx, `rename a ${kind}`);
  const table = PACK_GROUP_TABLES[kind];
  const column = COLUMNS[kind];
  return inTransaction(ctx, async (tx) => {
    const group = await getPackGroupRow(tx, kind, id);
    assertSeen(`The ${kind} "${group.name}"`, group.revision, revision);
    if (name === group.name) return id;
    const others = (await listPackGroups(tx, kind)).filter((row) => row.id !== id);
    const target = others.find((row) => foldName(row.name) === foldName(name)) ?? null;
    assertMergeable(kind, { name, mergeInto }, target);
    const packs = await tx.db
      .selectFrom("packs")
      .select("id")
      .where(column, "=", id)
      .orderBy("id")
      .execute();
    const packIds = packs.map((pack) => pack.id);

    if (target) {
      for (const chunk of inChunks(packIds)) {
        await tx.db
          .updateTable("packs")
          .set({ [column]: target.id, ...touchStamp(tx) })
          .where("id", "in", chunk)
          .execute();
      }
      await tx.db.deleteFrom(table).where("id", "=", id).execute();
      await passFormerNames(tx, kind, [id], target.id);
      await keepFormerName(tx, kind, group.name, target.id);
    } else {
      const slug = await chooseSlug(others, name);
      await tx.db
        .updateTable(table)
        .set({ name, slug, ...touchStamp(tx) })
        .where("id", "=", id)
        .execute();
      await keepFormerName(tx, kind, group.name, id);
      await dropFormerName(tx, kind, name);
    }
    for (const packId of packIds) await refreshAssetSearch(tx, packId);
    const keptId = target?.id ?? id;
    await tx.events.record(tx, {
      type: target ? `${kind}.merged` : `${kind}.renamed`,
      entity: kind,
      entityId: keptId,
      payload: {
        fields: ["name"],
        from: { id, name: group.name },
        to: target?.name ?? name,
        packs: packIds.length,
      },
    });
    return keptId;
  });
}
