import { sql } from "kysely";

import type { Config } from "../config.ts";
import { auditStamp, type Context } from "../context.ts";
import { inTransaction } from "../db/database.ts";
import { enqueueJob, renewJob } from "./jobs.ts";

export const LICENSE_COPY_JOB = "save-license-copy";
/** The dedupe key of that job is this and the id of the license. */
export const LICENSE_COPY_KEY = "license-copy:";

/** Whether pages may be read at all. When they may not, nothing is queued (AC-L28). */
export type PageReading = Pick<Config, "licenseFetch">;

/** The payload of the job that saves the web page of a license (spec §7.1). */
export interface LicenseCopyRequest {
  readonly licenseId: string;
  /** A person asked, so the page is read even when there is a copy or an earlier attempt. */
  readonly isRequested: boolean;
}

const RETRY_AFTER_MS = 24 * 60 * 60 * 1000;

/** Which licenses to look at. Without either, all of them. */
export interface LicenseScope {
  readonly packId?: string;
  readonly licenseId?: string;
}

/**
 * Queues a visit to the page of each license that has an address and is used by a pack, but has
 * neither a copy nor an earlier attempt. However many packs have it, its page is read once (AC-L10).
 * Without a scope, which is at a start, it also takes the pages that failed more than a day ago
 * (AC-L29). The caller must wake the runner afterwards.
 */
export async function enqueueLicenseCopies(ctx: Context, scope: LicenseScope = {}): Promise<void> {
  await inTransaction(ctx, async (tx) => {
    const isStart = scope.packId === undefined && scope.licenseId === undefined;
    const rows = await usedLicenses(tx, scope)
      .where("licenses.url", "is not", null)
      .where(hasNoCopy)
      .where(isStart ? isDue(tx) : isUntried)
      .select("licenses.id")
      .execute();
    for (const { id } of rows) await enqueueVisit(tx, { licenseId: id, isRequested: false });
  });
}

/** Does it for licenses that packs just got, when pages may be read. */
export async function enqueueNewLicenseCopies(
  ctx: Context,
  scope: LicenseScope,
  { licenseFetch }: PageReading,
): Promise<void> {
  if (licenseFetch) await enqueueLicenseCopies(ctx, scope);
}

/**
 * Queues a visit that a person asked for. One that waits already is done for them instead, and one
 * that runs is followed by another, because the page may have changed since it was read.
 */
export async function enqueueRequestedCopy(ctx: Context, licenseId: string): Promise<void> {
  await inTransaction(ctx, async (tx) => {
    const request = { licenseId, isRequested: true };
    await renewJob(tx, await enqueueVisit(tx, request), request);
    await tx.events.record(tx, {
      type: "license.copy_requested",
      entity: "license",
      entityId: licenseId,
    });
  });
}

/**
 * Forgets the last visit of a license whose address changed, because it was to another page, and
 * queues one to the new page when a pack has the license. That holds also when there is a copy,
 * which can be of the wrong page (spec §3.1). Whoever changed the address records the event.
 */
export async function enqueueVisitToNewAddress(
  ctx: Context,
  licenseId: string,
  { licenseFetch }: PageReading,
): Promise<void> {
  await ctx.db.deleteFrom("license_copy_attempts").where("license_id", "=", licenseId).execute();
  const license = await usedLicenses(ctx, { licenseId }).select("licenses.url").executeTakeFirst();
  if (!licenseFetch || !license?.url) return;
  const request = { licenseId, isRequested: true };
  await renewJob(ctx, await enqueueVisit(ctx, request), request);
}

function enqueueVisit(ctx: Context, request: LicenseCopyRequest): Promise<string> {
  return enqueueJob(ctx, LICENSE_COPY_JOB, request, `${LICENSE_COPY_KEY}${request.licenseId}`);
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
    .$if(!isRequested, (query) => query.where(hasNoCopy).where(isDue(ctx)))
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
  readonly outcome: "failed" | "refused";
  /** A sentence for a person. */
  readonly reason: string;
}

/** How a visit to the page of a license ended. Unchanged means that its newest copy has the text. */
export type Visit =
  | FailedVisit
  | { readonly url: string; readonly outcome: "saved" | "unchanged"; readonly reason: null };

/** Remembers how a visit ended, in place of the one before. */
export async function recordVisit(
  ctx: Context,
  licenseId: string,
  { url, outcome, reason }: Visit,
): Promise<void> {
  const stamp = auditStamp(ctx);
  const { updated_at, updated_by } = stamp;
  const values = { url, state: outcome, reason, tried_at: updated_at };
  await inTransaction(ctx, async (tx) => {
    await tx.db
      .insertInto("license_copy_attempts")
      .values({ id: tx.newId(), license_id: licenseId, ...values, ...stamp })
      .onConflict((conflict) =>
        conflict.column("license_id").doUpdateSet({ ...values, updated_at, updated_by }),
      )
      .execute();
    await tx.events.record(tx, {
      type: "license.page_visited",
      entity: "license",
      entityId: licenseId,
      payload: { url, outcome, reason },
    });
  });
}

/** The last visit to the page of a license, as a person is told of it. */
export interface LastVisit {
  readonly at: string;
  readonly outcome: Visit["outcome"];
  /** Null when the page was read. */
  readonly reason: string | null;
}

/** What is known about visits to the page of a license (AC-L30). */
export interface VisitState {
  /** Null when the page was never visited. */
  readonly lastVisit: LastVisit | null;
  /** Whether a visit waits or runs. */
  readonly isVisitPending: boolean;
}

export async function getVisitState(ctx: Context, licenseId: string): Promise<VisitState> {
  const { at, outcome, reason, isPending } = await ctx.db
    .selectFrom("licenses")
    .leftJoin("license_copy_attempts", "license_copy_attempts.license_id", "licenses.id")
    .where("licenses.id", "=", licenseId)
    .select(["tried_at as at", "state as outcome", "reason", isWaiting.as("isPending")])
    .executeTakeFirstOrThrow();
  return {
    lastVisit:
      at === null || outcome === null
        ? null
        : { at, outcome: outcome as LastVisit["outcome"], reason },
    isVisitPending: isPending === 1,
  };
}

/** A site that refused must not be asked again because its license got a local copy. */
export async function duplicateLastVisit(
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

/** A license that is used and has no text, which a person can add (AC-L12, AC-L28). */
export interface MissingCopy {
  readonly licenseId: string;
  readonly name: string;
  readonly url: string | null;
  /** Why its page was not saved. Null when there is no address, or nobody tried yet. */
  readonly reason: string | null;
}

/** How many pages are being read or wait for it. */
export async function countWaitingCopies(ctx: Context): Promise<number> {
  const { count } = await ctx.db
    .selectFrom("jobs")
    .select((eb) => eb.fn.countAll<number>().as("count"))
    .where("type", "=", LICENSE_COPY_JOB)
    .where("state", "in", ["queued", "running"])
    .executeTakeFirstOrThrow();
  return count;
}

/**
 * The licenses that packs have and that have no copy of their text, by name. With `exceptWaiting`
 * those are left out whose page is still to be read, because nobody is needed for them yet.
 */
export function listMissingCopies(
  ctx: Context,
  { exceptWaiting = false } = {},
): Promise<readonly MissingCopy[]> {
  return usedLicenses(ctx)
    .where(hasNoCopy)
    .$if(exceptWaiting, (query) => query.where(isWaiting, "=", 0))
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

const isWaiting = sql<number>`EXISTS (
  SELECT 1 FROM jobs
  WHERE jobs.dedupe_key = ${LICENSE_COPY_KEY} || licenses.id AND jobs.state IN ('queued', 'running')
)`;

const isUntried = sql<boolean>`license_copy_attempts.id IS NULL`;

/** Whether a page may be read without a person who asks: never tried, or failed some time ago. */
function isDue(ctx: Context) {
  const before = new Date(ctx.now().getTime() - RETRY_AFTER_MS).toISOString();
  return sql<boolean>`(${isUntried} OR (
    license_copy_attempts.state = 'failed' AND license_copy_attempts.tried_at < ${before}
  ))`;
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
