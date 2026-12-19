import { createHash } from "node:crypto";

import { sql } from "kysely";

import { actorLabel, auditStamp, type Context, touchStamp } from "../context.ts";
import { inTransaction } from "../db/database.ts";
import { cleanText, isBlank } from "../rules/plain-text.ts";
import { InvalidInputError } from "./errors.ts";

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

/** A copy to save. One without text is a file that a person has to open, known by its content. */
export type NewLicenseCopy = {
  readonly licenseId: string;
  readonly source: LicenseCopySource;
  readonly url?: string | null | undefined;
  readonly fileId?: string | null | undefined;
  readonly mediaType: string;
  /** When the text was as it is here. Now, when it is left out or in the future. */
  readonly takenAt?: string | null | undefined;
} & ({ readonly text: string } | { readonly text: null; readonly sha256: string });

/** Where a text can be offered again although nothing is new, because the same thing is read again. */
const REPEATING: ReadonlySet<LicenseCopySource> = new Set(["pack_file", "sidecar"]);

/**
 * Saves a text of a license beside its others, unless the newest copy has this text already. For a
 * file of a pack and a sidecar any copy counts, because they are applied again (AC-S10). Control
 * characters go. A text that holds nothing to read is refused, whatever its source, because every
 * empty license file would then count as this license (AC-L24).
 */
export async function addLicenseCopy(
  ctx: Context,
  copy: NewLicenseCopy,
): Promise<{ readonly id: string; readonly isNew: boolean }> {
  const text = copy.text === null ? null : cleanText(copy.text);
  if (text !== null && isBlank(text)) throw new InvalidInputError("The license text is empty.");
  const sha256 = text === null && copy.text === null ? copy.sha256 : hashText(text ?? "");
  const { licenseId, source, mediaType } = copy;
  const url = copy.url || null;
  return inTransaction(ctx, async (tx) => {
    const same = await findCopyByHash(tx, licenseId, sha256);
    const isKnown =
      REPEATING.has(source) || (await listNewestCopyIds(tx, licenseId)).get(licenseId) === same;
    if (same !== undefined && isKnown) return { id: same, isNew: false };
    const id = tx.newId();
    const stamp = auditStamp(tx);
    // A date in the future would keep the copy the newest for good.
    const now = Date.parse(stamp.created_at);
    const takenAt = Math.min(copy.takenAt ? Date.parse(copy.takenAt) : now, now);
    await tx.db
      .insertInto("license_copies")
      .values({
        id,
        license_id: licenseId,
        source,
        url,
        file_id: copy.fileId ?? null,
        sha256,
        media_type: mediaType,
        text,
        taken_at: new Date(takenAt).toISOString(),
        taken_by: actorLabel(tx.actor),
        ...stamp,
      })
      .execute();
    await tx.events.record(tx, {
      type: "license.copy_saved",
      entity: "license",
      entityId: licenseId,
      payload: { copyId: id, source, url },
    });
    return { id, isNew: true };
  });
}

/** What tells copies apart. */
export function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** The newest copy with this content. */
async function findCopyByHash(
  ctx: Context,
  licenseId: string,
  sha256: string,
): Promise<string | undefined> {
  const row = await ctx.db
    .selectFrom("license_copies")
    .select("id")
    .where("license_id", "=", licenseId)
    .where("sha256", "=", sha256)
    .orderBy("taken_at", "desc")
    .orderBy("id", "desc")
    .executeTakeFirst();
  return row?.id;
}

/** Whether the license has this text already. */
export async function hasLicenseText(
  ctx: Context,
  licenseId: string,
  text: string,
): Promise<boolean> {
  return (await findCopyByHash(ctx, licenseId, hashText(cleanText(text)))) !== undefined;
}

/** What the license files of a pack offer to its license. */
export interface PackLicenseFindings {
  /** An address that is all that one of the files holds. */
  readonly address: string | null;
  /** The file that can be a copy, by its path in the pack. */
  readonly copy: {
    readonly path: string;
    readonly mediaType: string;
    /** Null for a type that gives no text. */
    readonly text: string | null;
  } | null;
}

export const NO_LICENSE_FILES: PackLicenseFindings = { address: null, copy: null };

/** Whether a person emptied the address of a license that has none. Their choice stays (AC-D6). */
async function wasAddressRemoved({ db }: Context, licenseId: string): Promise<boolean> {
  const { rows } = await sql`
    SELECT 1 FROM events
    WHERE entity_id = ${licenseId} AND entity = 'license' AND type = 'license.edited'
      AND payload ->> '$.details.url' IS NOT NULL
    LIMIT 1
  `.execute(db);
  return rows.length > 0;
}

/**
 * Fills what the license of a pack still misses from the pack's own files: an address, and a text
 * when it has no copy at all (AC-L14, AC-L24). A curated license takes nothing from a pack, because
 * anyone can make one.
 */
export async function fillFromPack(
  ctx: Context,
  packId: string,
  licenseId: string,
  { address, copy }: PackLicenseFindings,
): Promise<void> {
  const license = await ctx.db
    .selectFrom("licenses")
    .select(["url", "is_curated"])
    .where("id", "=", licenseId)
    .executeTakeFirstOrThrow();
  if (license.is_curated === 1) return;
  if (license.url === null && address !== null && !(await wasAddressRemoved(ctx, licenseId))) {
    await ctx.db
      .updateTable("licenses")
      .set({ url: address, ...touchStamp(ctx) })
      .where("id", "=", licenseId)
      .execute();
    await ctx.events.record(ctx, {
      type: "license.address_found",
      entity: "license",
      entityId: licenseId,
      payload: { url: address, packId },
    });
  }
  if (copy === null || (await listNewestCopyIds(ctx, licenseId)).size > 0) return;
  const { path, mediaType, text } = copy;
  const file = await ctx.db
    .selectFrom("files")
    .select(["id", "sha256"])
    .where("pack_id", "=", packId)
    .where("rel_path", "=", path)
    .executeTakeFirstOrThrow();
  await addLicenseCopy(ctx, {
    licenseId,
    source: "pack_file",
    fileId: file.id,
    mediaType,
    ...(text === null ? { text, sha256: file.sha256 } : { text }),
  });
}

/**
 * Gives a license rows of its own for all saved copies of another one. Returns the id of the new
 * row for each of the old ones.
 */
export async function duplicateCopies(
  ctx: Context,
  fromId: string,
  toId: string,
): Promise<ReadonlyMap<string, string>> {
  const copies = await ctx.db
    .selectFrom("license_copies")
    .selectAll()
    .where("license_id", "=", fromId)
    .orderBy("id")
    .execute();
  const newIds = new Map<string, string>();
  for (const copy of copies) {
    const id = ctx.newId();
    newIds.set(copy.id, id);
    await ctx.db
      .insertInto("license_copies")
      .values({ ...copy, id, license_id: toId, ...auditStamp(ctx) })
      .execute();
  }
  return newIds;
}
