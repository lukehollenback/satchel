import { auditStamp, type Context, touchStamp } from "../context.ts";
import { inTransaction } from "../db/database.ts";
import { slugify } from "../paths.ts";
import { writeFields } from "./fields.ts";

/** The library folder that holds unfinished imports, one folder per archive id. */
export const TEMP_FOLDER = ".satchel-tmp";

/** Statuses from least to most advanced (spec §5.2). `ignored` is not a step, so it is left out. */
const STATUS_ORDER = ["staged", "imported", "analyzed", "reviewed"] as const;

export type PackStatus = (typeof STATUS_ORDER)[number] | "ignored";

/**
 * Where a pack points until its import reserves a real folder: the folder it is extracted to.
 * Every pack needs a unique path from the start, and this one can never be a finished pack's.
 */
export function unreservedRootPath(archiveId: string): string {
  return `${TEMP_FOLDER}/${archiveId}`;
}

/** Creates the pack of a newly found archive. It has no folder of its own yet. */
export async function createStagedPack(
  ctx: Context,
  name: string,
  archiveId: string,
): Promise<string> {
  return inTransaction(ctx, async (tx) => {
    const id = tx.newId();
    await tx.db
      .insertInto("packs")
      .values({
        id,
        name,
        slug: slugify(name),
        root_path: unreservedRootPath(archiveId),
        status: "staged",
        ...auditStamp(tx),
      })
      .execute();
    await writeFields(tx, "pack", id, { name });
    return id;
  });
}

/** Claims a folder for a pack. False when another pack holds it, even one that is importing now. */
export async function tryReserveRootPath(
  ctx: Context,
  packId: string,
  rootPath: string,
): Promise<boolean> {
  return inTransaction(ctx, async (tx) => {
    const holder = await tx.db
      .selectFrom("packs")
      .select("id")
      .where("root_path", "=", rootPath)
      .executeTakeFirst();
    if (holder) return holder.id === packId;
    await moveRootPath(tx, packId, rootPath);
    return true;
  });
}

export async function moveRootPath(ctx: Context, packId: string, rootPath: string): Promise<void> {
  await ctx.db
    .updateTable("packs")
    .set({ root_path: rootPath, ...touchStamp(ctx) })
    .where("id", "=", packId)
    .execute();
}

export async function setPackStatus(
  ctx: Context,
  packId: string,
  status: PackStatus,
): Promise<void> {
  await ctx.db
    .updateTable("packs")
    .set({ status, ...touchStamp(ctx) })
    .where("id", "=", packId)
    .execute();
}

/**
 * Derives a pack's status from its assets: the least advanced one that is not ignored (spec §3).
 * When all of them are ignored, so is the pack. A pack without assets keeps its status.
 */
export async function refreshPackStatus(ctx: Context, packId: string): Promise<void> {
  await inTransaction(ctx, async (tx) => {
    const rows = await tx.db
      .selectFrom("assets")
      .select("status")
      .distinct()
      .where("pack_id", "=", packId)
      .execute();
    if (rows.length === 0) return;
    const present = new Set(rows.map((row) => row.status));
    const status = STATUS_ORDER.find((candidate) => present.has(candidate)) ?? "ignored";
    await setPackStatus(tx, packId, status);
  });
}

export interface PackFolder {
  readonly id: string;
  readonly rootPath: string;
}

/** Packs whose files are in place. A staged pack, or one ignored before its import, has none. */
export function listImportedPacks(ctx: Context): Promise<PackFolder[]> {
  return ctx.db
    .selectFrom("packs")
    .select(["id", "root_path as rootPath"])
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom("files")
          .select("files.id")
          .whereRef("files.pack_id", "=", "packs.id")
          .limit(1),
      ),
    )
    .orderBy("id")
    .execute();
}

export function countPacksByStatus(
  ctx: Context,
): Promise<{ readonly status: string; readonly count: number }[]> {
  return ctx.db
    .selectFrom("packs")
    .select((eb) => ["status", eb.fn.countAll<number>().as("count")])
    .groupBy("status")
    .orderBy("status")
    .execute();
}
