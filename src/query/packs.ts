import { auditStamp, type Context, touchStamp } from "../context.ts";
import { inTransaction } from "../db/database.ts";
import { slugify } from "../paths.ts";
import { inChunks } from "./chunks.ts";
import { NotFoundError } from "./errors.ts";
import { writeFields } from "./fields.ts";

/** The library folder that holds unfinished imports, one folder per archive id. */
export const TEMP_FOLDER = ".satchel-tmp";

/** Statuses from least to most advanced (spec §5.2). `ignored` is not a step, so it is left out. */
const STATUS_ORDER = ["staged", "imported", "analyzed", "reviewed"] as const;

export type PackStatus = (typeof STATUS_ORDER)[number] | "ignored";

/**
 * The status after something other than a person asks for `wanted`. It never goes down (spec §6.3).
 * What was set aside as no asset can become one, and the reverse as long as nobody worked on it.
 */
export function raiseStatus(current: PackStatus, wanted: PackStatus): PackStatus {
  if (current === "ignored") return wanted;
  if (wanted === "ignored") return current === "imported" ? wanted : current;
  return STATUS_ORDER.indexOf(wanted) > STATUS_ORDER.indexOf(current) ? wanted : current;
}

/**
 * Where a pack points until its import reserves a real folder: the folder its import works in.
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

/** The status that holds for all of these. Nobody looked at an ignored one, so it counts as new. */
export function lowestStatus(statuses: readonly PackStatus[]): PackStatus {
  if (statuses.every((status) => status === "ignored")) return "ignored";
  if (statuses.includes("ignored")) return "imported";
  return STATUS_ORDER.find((status) => statuses.includes(status)) ?? "imported";
}

/** Writes nothing when the pack has this status already. */
export async function setPackStatus(
  ctx: Context,
  packId: string,
  status: PackStatus,
): Promise<void> {
  const stamp = touchStamp(ctx);
  await ctx.db
    .updateTable("packs")
    .set({ status, ...stamp })
    // Only when it becomes ready, because a dismissal of the review holds until then (spec §11.1).
    .$if(status === "analyzed", (query) => query.set({ ready_at: stamp.updated_at }))
    .where("id", "=", packId)
    .where("status", "!=", status)
    .execute();
}

/**
 * Derives a pack's status from its assets: the least advanced one that is not ignored (spec §3).
 * When all of them are ignored, so is the pack. A pack without assets keeps its status.
 */
export async function refreshPackStatus(ctx: Context, packId: string): Promise<PackStatus | null> {
  return inTransaction(ctx, async (tx) => {
    const rows = await tx.db
      .selectFrom("assets")
      .select("status")
      .distinct()
      .where("pack_id", "=", packId)
      .execute();
    if (rows.length === 0) return null;
    const present = new Set(rows.map((row) => row.status));
    const status = STATUS_ORDER.find((candidate) => present.has(candidate)) ?? "ignored";
    await setPackStatus(tx, packId, status);
    return status;
  });
}

export interface PackLicensing {
  readonly licenseId: string | null;
  readonly licenseState: string;
  readonly confirmedCopyId: string | null;
  /** True when a person chose or confirmed the license. */
  readonly isLicenseDecided: boolean;
  readonly entitlementId: string | null;
  /** True when a person wrote, accepted or removed the entitlement. */
  readonly isEntitlementDecided: boolean;
}

export async function getPackLicensing(ctx: Context, packId: string): Promise<PackLicensing> {
  const pack = await ctx.db
    .selectFrom("packs")
    .select(["license_id", "license_state", "confirmed_copy_id", "entitlement_id"])
    .where("id", "=", packId)
    .executeTakeFirstOrThrow();
  const origins = await ctx.db
    .selectFrom("provenance")
    .select(["field", "source", "accepted_at"])
    .where("entity", "=", "pack")
    .where("entity_id", "=", packId)
    .where("field", "in", ["license", "entitlement"])
    .execute();
  const decided = new Map(
    origins.map((row) => [row.field, row.source === "human" || row.accepted_at !== null]),
  );
  return {
    licenseId: pack.license_id,
    licenseState: pack.license_state,
    confirmedCopyId: pack.confirmed_copy_id,
    isLicenseDecided: decided.get("license") === true,
    entitlementId: pack.entitlement_id,
    isEntitlementDecided: decided.get("entitlement") === true,
  };
}

export async function assertPackExists({ db }: Context, id: string): Promise<void> {
  const pack = await db.selectFrom("packs").select("id").where("id", "=", id).executeTakeFirst();
  if (!pack) throw new NotFoundError("pack", id);
}

const MAX_PACKS_NAMED = 3;

/** The first few packs of a list, for a message. */
export function namePacks(packs: readonly { readonly name: string }[]): string {
  const names = packs.slice(0, MAX_PACKS_NAMED).map((pack) => `"${pack.name}"`);
  const more = packs.length - names.length;
  return `${names.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

/** The names of these packs, by id. */
export async function listPackNames(
  ctx: Context,
  ids: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  const names = new Map<string, string>();
  for (const chunk of inChunks(ids)) {
    const rows = await ctx.db
      .selectFrom("packs")
      .select(["id", "name"])
      .where("id", "in", chunk)
      .execute();
    for (const { id, name } of rows) names.set(id, name);
  }
  return names;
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
