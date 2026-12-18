import { auditStamp, type Context } from "../context.ts";

export type LicenseCopySource = "pack_file" | "web_page" | "person" | "sidecar";

/** A text of a license as it was at one time (spec §7.1). */
export interface LicenseCopyView {
  readonly id: string;
  readonly source: LicenseCopySource;
  readonly url: string | null;
  readonly fileId: string | null;
  readonly mediaType: string;
  /** Null when the copy is a file that gives no plain text. */
  readonly text: string | null;
  readonly takenAt: string;
  readonly takenBy: string;
}

/**
 * The id of the newest copy of each license that has one, or of this license. It reads no texts,
 * and puts the copies in the same order as `listLicenseCopies`.
 */
export async function listNewestCopyIds(
  ctx: Context,
  licenseId?: string,
): Promise<ReadonlyMap<string, string>> {
  const rows = await ctx.db
    .selectFrom("license_copies")
    .select(["license_id", "id"])
    .$if(licenseId !== undefined, (query) => query.where("license_id", "=", licenseId ?? ""))
    .orderBy("taken_at")
    .orderBy("id")
    .execute();
  // The last one of each license stays.
  return new Map(rows.map((row) => [row.license_id, row.id]));
}

/** The saved copies of a license, the newest first. */
export async function listLicenseCopies(
  ctx: Context,
  licenseId: string,
): Promise<readonly LicenseCopyView[]> {
  const rows = await ctx.db
    .selectFrom("license_copies")
    .select([
      "id",
      "source",
      "url",
      "file_id as fileId",
      "media_type as mediaType",
      "text",
      "taken_at as takenAt",
      "taken_by as takenBy",
    ])
    .where("license_id", "=", licenseId)
    .orderBy("taken_at", "desc")
    .orderBy("id", "desc")
    .execute();
  return rows.map((row) => ({ ...row, source: row.source as LicenseCopySource }));
}

/** Gives a license rows of its own for all saved copies of another one. */
export async function duplicateCopies(ctx: Context, fromId: string, toId: string): Promise<void> {
  const copies = await ctx.db
    .selectFrom("license_copies")
    .selectAll()
    .where("license_id", "=", fromId)
    .orderBy("id")
    .execute();
  for (const copy of copies) {
    await ctx.db
      .insertInto("license_copies")
      .values({ ...copy, id: ctx.newId(), license_id: toId, ...auditStamp(ctx) })
      .execute();
  }
}
