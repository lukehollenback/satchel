import { type Context, touchStamp } from "../context.ts";
import { inTransaction } from "../db/database.ts";
import type { ArchivesTable, SidecarTrust } from "../db/schema.ts";
import { ArchiveStateError, getArchiveReport, getImportTarget } from "./archives.ts";
import { enqueueJob, restartJobCount } from "./jobs.ts";

export const APPLY_SIDECAR_JOB = "apply-sidecar";
/** Its payload names the archive and the pack. */
export const RESTORE_JOB = "restore-sidecar";

/** Queues applying the sidecar of an imported archive. The caller must wake the runner. */
export async function enqueueSidecar(ctx: Context, archiveId: string): Promise<void> {
  await enqueueJob(ctx, APPLY_SIDECAR_JOB, { archiveId }, sidecarKey(archiveId));
}

function sidecarKey(archiveId: string): string {
  return `${APPLY_SIDECAR_JOB}:${archiveId}`;
}

/** Queues it because a person asked, with a new count of starts. The caller must wake the runner. */
export async function requestSidecar(ctx: Context, archiveId: string): Promise<void> {
  const { state } = await getImportTarget(ctx, archiveId);
  if (state !== "imported") {
    throw new ArchiveStateError(
      `The archive "${archiveId}" is not imported, so it cannot take a sidecar.`,
    );
  }
  await inTransaction(ctx, async (tx) => {
    await enqueueSidecar(tx, archiveId);
    await restartJobCount(tx, sidecarKey(archiveId));
  });
}

interface SeenSidecar {
  readonly path: string;
  readonly fingerprint: string;
}

/** Whether an export wrote the sidecar that has this fingerprint, as far as the library knows. */
export function isWrittenByExport(
  target: Pick<ArchivesTable, "sidecar_sha256" | "sidecar_trust" | "sidecar_writing">,
  fingerprint: string,
): boolean {
  const isApplied = fingerprint === target.sidecar_sha256;
  return (
    fingerprint === target.sidecar_writing || (isApplied && target.sidecar_trust === "written")
  );
}

/**
 * Remembers the sidecar that was applied, so that it is never applied or listed again.
 * With trust that is `lost`, something that only a person can say was lowered, and the sidecar waits
 * for a person (spec §6.4). It is `settled` once a person restored it, unless an export wrote it.
 */
export async function markSidecarApplied(
  ctx: Context,
  archiveId: string,
  { path, fingerprint }: SeenSidecar,
  trust: Exclude<SidecarTrust, "unknown">,
): Promise<void> {
  const at = ctx.now().toISOString();
  await ctx.db
    .updateTable("archives")
    .set({
      sidecar_path: path,
      sidecar_sha256: fingerprint,
      sidecar_pending: 0,
      sidecar_listed: null,
      sidecar_noted_at: at,
      sidecar_refused: null,
      sidecar_error: null,
      sidecar_trust: trust,
      sidecar_claims_at: trust === "lost" ? at : null,
      sidecar_writing: null,
      ...touchStamp(ctx),
    })
    .where("id", "=", archiveId)
    .execute();
}

/** Writes down what an applied sidecar claims, unless another one was applied meanwhile. */
export async function markSidecarJudged(
  ctx: Context,
  archiveId: string,
  { path, fingerprint }: SeenSidecar,
  trust: "none" | "lost",
): Promise<void> {
  await inTransaction(ctx, async (tx) => {
    const { numUpdatedRows } = await tx.db
      .updateTable("archives")
      .set({
        sidecar_trust: trust,
        sidecar_claims_at: trust === "lost" ? tx.now().toISOString() : null,
        ...touchStamp(tx),
      })
      .where("id", "=", archiveId)
      .where("sidecar_sha256", "=", fingerprint)
      .where("sidecar_trust", "=", "unknown")
      .executeTakeFirst();
    if (trust === "none" || numUpdatedRows === 0n) return;
    await tx.events.record(tx, {
      type: "sidecar.judged",
      entity: "archive",
      entityId: archiveId,
      payload: { path },
    });
  });
}

/**
 * Remembers what an export is about to do beside an archive, before it does anything. So a scan
 * knows the content for Satchel's own also when the process is killed right after that, and the
 * hidden file is found wherever the archive is by then (AC-S25).
 */
export async function announceSidecar(
  ctx: Context,
  archiveId: string,
  {
    fingerprint,
    hidden,
    replaced,
  }: {
    readonly fingerprint: string;
    readonly hidden: string;
    readonly replaced: string | null;
  },
): Promise<void> {
  await ctx.db
    .updateTable("archives")
    .set({
      sidecar_writing: fingerprint,
      sidecar_hidden: hidden,
      sidecar_replaced: replaced,
      ...touchStamp(ctx),
    })
    .where("id", "=", archiveId)
    .execute();
}

/**
 * Takes a sidecar that an export wrote for the applied one, because it says what the library has.
 * Nothing that a page shows changes, so there is no event (AC-S9).
 */
export async function markSidecarExported(
  ctx: Context,
  archiveId: string,
  { path, fingerprint }: SeenSidecar,
): Promise<void> {
  await ctx.db
    .updateTable("archives")
    .set({
      sidecar_path: path,
      sidecar_sha256: fingerprint,
      sidecar_trust: "written",
      sidecar_claims_at: null,
      sidecar_writing: null,
      ...touchStamp(ctx),
    })
    .where("id", "=", archiveId)
    .execute();
}

/** Remembers a sidecar that cannot be used and why. It is tried again once it changes. */
export async function markSidecarRefused(
  ctx: Context,
  archiveId: string,
  { path, fingerprint }: SeenSidecar,
  error: string,
): Promise<void> {
  await inTransaction(ctx, async (tx) => {
    await tx.db
      .updateTable("archives")
      .set({
        sidecar_path: path,
        sidecar_pending: 0,
        sidecar_listed: null,
        sidecar_noted_at: tx.now().toISOString(),
        sidecar_refused: fingerprint,
        sidecar_error: error,
        ...touchStamp(tx),
      })
      .where("id", "=", archiveId)
      .execute();
    await tx.events.record(tx, {
      type: "sidecar.refused",
      entity: "archive",
      entityId: archiveId,
      payload: { path, error },
    });
  });
}

/**
 * Lists a changed sidecar for a person by its fingerprint, or drops what was listed when that is
 * null. An earlier refusal is over.
 */
export async function noteSidecar(
  ctx: Context,
  archiveId: string,
  path: string | null,
  listed: string | null,
): Promise<void> {
  await inTransaction(ctx, async (tx) => {
    await tx.db
      .updateTable("archives")
      .set({
        sidecar_path: path,
        sidecar_pending: listed === null ? 0 : 1,
        sidecar_listed: listed,
        // Dropping is not news. It also happens when the archive only moved.
        ...(listed === null ? {} : { sidecar_noted_at: tx.now().toISOString() }),
        sidecar_refused: null,
        sidecar_error: null,
        ...touchStamp(tx),
      })
      .where("id", "=", archiveId)
      .execute();
    await tx.events.record(tx, {
      type: listed === null ? "sidecar.settled" : "sidecar.waiting",
      entity: "archive",
      entityId: archiveId,
      payload: { path },
    });
  });
}

/** Puts the result of a late sidecar into the report of the import, or null for none. */
export async function reportSidecar(
  ctx: Context,
  archiveId: string,
  sidecar: unknown,
): Promise<void> {
  await inTransaction(ctx, async (tx) => {
    const report: unknown = JSON.parse((await getArchiveReport(tx, archiveId)) ?? "{}");
    await tx.db
      .updateTable("archives")
      .set({ report: JSON.stringify({ ...(report as object), sidecar }), ...touchStamp(tx) })
      .where("id", "=", archiveId)
      .execute();
  });
}

/** Where the sidecars of the imported archives and folders are in `downloads/`, as last seen. */
export async function listSidecarPaths({ db }: Context): Promise<readonly string[]> {
  const rows = await db
    .selectFrom("archives")
    .select("sidecar_path")
    .where("state", "=", "imported")
    .where("sidecar_path", "is not", null)
    .orderBy("sidecar_path")
    .execute();
  return rows.flatMap((row) => row.sidecar_path ?? []);
}
