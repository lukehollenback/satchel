import type { Context } from "../context.ts";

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
