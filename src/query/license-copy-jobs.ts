import { sql } from "kysely";

import { auditStamp, type Context } from "../context.ts";
import { inTransaction } from "../db/database.ts";
import { enqueueJob, renewQueuedJob } from "./jobs.ts";

export const LICENSE_COPY_JOB = "save-license-copy";

/** The payload of the job that saves the web page of a license (spec §7.1). */
export interface LicenseCopyRequest {
  readonly licenseId: string;
  /** A person asked, so the page is read even when there is a copy or an earlier attempt. */
  readonly isRequested: boolean;
}

/** Which licenses to look at. Without either, all of them. */
export interface LicenseScope {
  readonly packId?: string;
  readonly licenseId?: string;
}

/**
 * Queues a visit to the page of each license that has an address and is used by a pack, but has
 * neither a copy nor an earlier attempt. However many packs have it, its page is read once (AC-L10).
 * The caller must wake the runner afterwards.
 */
export async function enqueueLicenseCopies(ctx: Context, scope: LicenseScope = {}): Promise<void> {
  await inTransaction(ctx, async (tx) => {
    const rows = await usedLicenses(tx, scope)
      .where("licenses.url", "is not", null)
      .where(hasNoCopy)
      .where("license_copy_attempts.id", "is", null)
      .select("licenses.id")
      .execute();
    for (const { id } of rows) await enqueueVisit(tx, { licenseId: id, isRequested: false });
  });
}

/** Queues a visit that a person asked for. One that waits already is done for them instead. */
export async function enqueueRequestedCopy(ctx: Context, licenseId: string): Promise<void> {
  await inTransaction(ctx, async (tx) => {
    const request = { licenseId, isRequested: true };
    await renewQueuedJob(tx, await enqueueVisit(tx, request), request);
  });
}

function enqueueVisit(ctx: Context, request: LicenseCopyRequest): Promise<string> {
  return enqueueJob(ctx, LICENSE_COPY_JOB, request, `license-copy:${request.licenseId}`);
}

/** A license and the address of its page, when the request is still worth a visit. */
export interface PageToCopy {
  readonly name: string;
  readonly url: string;
}

/** Null when nothing is to be read any more, for example because a person added the text. */
export async function findPageToCopy(
  ctx: Context,
  { licenseId, isRequested }: LicenseCopyRequest,
): Promise<PageToCopy | null> {
  const row = await usedLicenses(ctx, { licenseId })
    .$if(!isRequested, (query) =>
      query.where(hasNoCopy).where("license_copy_attempts.id", "is", null),
    )
    .select(["licenses.name", "licenses.url"])
    .executeTakeFirst();
  return row?.url ? { name: row.name, url: row.url } : null;
}

/** Whether any pack has the license, or an asset in one. */
export async function isLicenseUsed(ctx: Context, licenseId: string): Promise<boolean> {
  const row = await usedLicenses(ctx, { licenseId }).select("licenses.id").executeTakeFirst();
  return row !== undefined;
}

export interface FailedVisit {
  readonly url: string;
  /** Refused means that asking again gives the same answer. */
  readonly state: "failed" | "refused";
  /** A sentence for a person. */
  readonly reason: string;
}

/** Remembers why a page was not saved, in place of what was remembered before. */
export async function recordFailedVisit(
  ctx: Context,
  licenseId: string,
  { url, state, reason }: FailedVisit,
): Promise<void> {
  const stamp = auditStamp(ctx);
  const { updated_at, updated_by } = stamp;
  const values = { url, state, reason, tried_at: updated_at };
  await ctx.db
    .insertInto("license_copy_attempts")
    .values({ id: ctx.newId(), license_id: licenseId, ...values, ...stamp })
    .onConflict((conflict) =>
      conflict.column("license_id").doUpdateSet({ ...values, updated_at, updated_by }),
    )
    .execute();
}

/** A site that refused must not be asked again because its license got a local copy. */
export async function duplicateFailedVisit(
  ctx: Context,
  fromId: string,
  toId: string,
): Promise<void> {
  const visit = await ctx.db
    .selectFrom("license_copy_attempts")
    .selectAll()
    .where("license_id", "=", fromId)
    .executeTakeFirst();
  if (!visit) return;
  await ctx.db
    .insertInto("license_copy_attempts")
    .values({ ...visit, id: ctx.newId(), license_id: toId, ...auditStamp(ctx) })
    .execute();
}

export async function forgetFailedVisit(ctx: Context, licenseId: string): Promise<void> {
  await ctx.db.deleteFrom("license_copy_attempts").where("license_id", "=", licenseId).execute();
}

/** A license that is used and has no text, which a person can add (AC-L12, AC-L28). */
export interface MissingCopy {
  readonly licenseId: string;
  readonly name: string;
  readonly url: string | null;
  /** Why its page was not saved. Null when there is no address, or nobody tried yet. */
  readonly reason: string | null;
}

/** The licenses that packs have and that have no copy of their text, by name. */
export function listMissingCopies(ctx: Context): Promise<readonly MissingCopy[]> {
  return usedLicenses(ctx)
    .where(hasNoCopy)
    .select([
      "licenses.id as licenseId",
      "licenses.name",
      "licenses.url",
      "license_copy_attempts.reason",
    ])
    .orderBy("licenses.name")
    .orderBy("licenses.id")
    .execute();
}

const hasNoCopy = sql<boolean>`NOT EXISTS (
  SELECT 1 FROM license_copies WHERE license_copies.license_id = licenses.id
)`;

/**
 * The licenses that packs or their assets have. The inner query names all of them at once, because
 * looking for the assets of each license would read every asset again each time.
 */
function usedLicenses({ db }: Context, { packId, licenseId }: LicenseScope = {}) {
  const inPack = packId === undefined ? sql`` : sql`AND id = ${packId}`;
  const ofPack = packId === undefined ? sql`` : sql`AND pack_id = ${packId}`;
  return db
    .selectFrom("licenses")
    .leftJoin("license_copy_attempts", "license_copy_attempts.license_id", "licenses.id")
    .where(
      sql<boolean>`licenses.id IN (
        SELECT license_id FROM packs WHERE license_id IS NOT NULL ${inPack}
        UNION SELECT license_id FROM assets WHERE license_id IS NOT NULL ${ofPack}
      )`,
    )
    .$if(licenseId !== undefined, (query) => query.where("licenses.id", "=", licenseId ?? ""));
}
