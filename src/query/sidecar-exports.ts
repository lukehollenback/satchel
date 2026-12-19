import { sql } from "kysely";

import { auditStamp, type Context, touchStamp } from "../context.ts";
import { inSnapshot, inTransaction } from "../db/database.ts";
import type { ExportCause } from "../rules/export-causes.ts";
import { sortNaturally } from "../rules/search-words.ts";
import { ArchiveStateError } from "./archives.ts";
import { inChunks } from "./chunks.ts";
import { NotFoundError } from "./errors.ts";
import { causeOf, EXPORT_SENTENCES } from "./export-sentences.ts";
import { LOST_CLAIMS_KEY } from "./inbox-dismissals.ts";
import { enqueueJob, restartJobCount } from "./jobs.ts";
import { LICENSE_COPY_JOB } from "./license-copy-jobs.ts";

export const EXPORT_JOB = "export-sidecars";

/** How many packs that were left out are named. */
const MAX_LEFT_OUT = 500;

/** Which work a job does. It is over when the export has another part by now. */
export interface ExportPart {
  readonly exportId: string;
  readonly part: number;
}

const keyOf = ({ exportId, part }: ExportPart): string => `${EXPORT_JOB}:${exportId}:${part}`;

/**
 * Queues the export of the sidecars of these packs, or of all. Packs that are asked for while an
 * export is under way are added to it (AC-S26). The caller must wake the runner.
 */
export async function requestExport(ctx: Context, packIds?: readonly string[]): Promise<void> {
  await inTransaction(ctx, async (tx) => {
    const wanted = await listExportable(tx, packIds);
    const running = await findRunning(tx);
    if (running) {
      await addPacks(tx, wanted);
      await restartJobCount(tx, keyOf(running));
      return;
    }
    await tx.db.deleteFrom("sidecar_export_packs").execute();
    await tx.db.deleteFrom("sidecar_exports").execute();
    const work = { exportId: tx.newId(), part: 1 };
    await tx.db
      .insertInto("sidecar_exports")
      .values({
        id: work.exportId,
        started_at: tx.now().toISOString(),
        finished_at: null,
        part: work.part,
        ...auditStamp(tx),
      })
      .execute();
    await addPacks(tx, wanted);
    await enqueueJob(tx, EXPORT_JOB, work, keyOf(work));
  });
}

async function listExportable(
  { db }: Context,
  packIds: readonly string[] | undefined,
): Promise<readonly string[]> {
  const rows = await db
    .selectFrom("packs")
    .leftJoin("archives", (join) =>
      join.onRef("archives.pack_id", "=", "packs.id").on("archives.state", "=", "imported"),
    )
    .select(["packs.id", "archives.id as archiveId"])
    .orderBy("packs.id")
    .execute();
  if (packIds === undefined) return rows.flatMap((row) => (row.archiveId === null ? [] : row.id));
  const archives = new Map(rows.map((row) => [row.id, row.archiveId]));
  for (const id of packIds) {
    const archive = archives.get(id);
    if (archive === undefined) throw new NotFoundError("pack", id);
    if (archive === null) throw new ArchiveStateError(`The pack "${id}" is not imported.`);
  }
  return [...new Set(packIds)];
}

/** Puts packs into the export. One that it was done with is done again. */
async function addPacks(ctx: Context, packIds: readonly string[]): Promise<void> {
  for (const chunk of inChunks(packIds)) {
    await ctx.db
      .insertInto("sidecar_export_packs")
      .values(
        chunk.map((packId) => ({
          id: ctx.newId(),
          pack_id: packId,
          outcome: null,
          reason: null,
          kept_original: 0,
          ...auditStamp(ctx),
        })),
      )
      .onConflict((conflict) =>
        conflict.column("pack_id").doUpdateSet({
          outcome: null,
          reason: null,
          kept_original: 0,
          ...touchStamp(ctx),
        }),
      )
      .execute();
  }
}

/** The export that a job still works on, or null. */
async function findRunning({ db }: Context): Promise<ExportPart | null> {
  const row = await db
    .selectFrom("sidecar_exports")
    .select(["id as exportId", "part"])
    .where("finished_at", "is", null)
    .executeTakeFirst();
  if (!row) return null;
  const job = await db
    .selectFrom("jobs")
    .select("id")
    .where("dedupe_key", "=", keyOf(row))
    .where("state", "in", ["queued", "running"])
    .executeTakeFirst();
  return job ? row : null;
}

/**
 * The next pack that waits in the export, or null. Then the export is finished, or it is not the
 * work of this job any more.
 */
export async function takeNextPack(ctx: Context, work: ExportPart): Promise<string | null> {
  return inTransaction(ctx, async (tx) => {
    const row = await tx.db
      .selectFrom("sidecar_exports")
      .select(["id", "part"])
      .where("finished_at", "is", null)
      .executeTakeFirst();
    if (row?.id !== work.exportId || row.part !== work.part) return null;
    const next = await tx.db
      .selectFrom("sidecar_export_packs")
      .select("pack_id")
      .where("outcome", "is", null)
      .orderBy("id")
      .limit(1)
      .executeTakeFirst();
    if (next) return next.pack_id;
    // In the same transaction, so that no pack that is asked for now is forgotten.
    await tx.db
      .updateTable("sidecar_exports")
      .set({ finished_at: tx.now().toISOString(), ...touchStamp(tx) })
      .execute();
    return null;
  });
}

/** Whether this part of the export was the last one. */
export async function isFinished(
  { db }: Context,
  { exportId, part }: ExportPart,
): Promise<boolean> {
  const row = await db
    .selectFrom("sidecar_exports")
    .select("id")
    .where("id", "=", exportId)
    .where("part", "=", part)
    .where("finished_at", "is not", null)
    .executeTakeFirst();
  return row !== undefined;
}

export type ExportOutcome =
  | {
      readonly is: "written";
      /** What a person wrote was replaced, and stays under the name of an original (AC-S38). */
      readonly hasOriginal: boolean;
    }
  | { readonly is: "unchanged" }
  | { readonly is: "left_out"; readonly reason: string };

/** What was done stands, so a job that is cut off later did not fail at this pack. */
export async function recordOutcome(
  ctx: Context,
  work: ExportPart,
  packId: string,
  outcome: ExportOutcome,
): Promise<void> {
  await inTransaction(ctx, async (tx) => {
    await tx.db
      .updateTable("sidecar_export_packs")
      .set({
        outcome: outcome.is,
        reason: outcome.is === "left_out" ? outcome.reason : null,
        kept_original: outcome.is === "written" && outcome.hasOriginal ? 1 : 0,
        ...touchStamp(tx),
      })
      .where("pack_id", "=", packId)
      .execute();
    await restartJobCount(tx, keyOf(work));
  });
}

/** Queues the rest behind all other work that waits. False when there is none (AC-S26). */
export async function giveWay(ctx: Context, work: ExportPart): Promise<boolean> {
  return inTransaction(ctx, async (tx) => {
    const other = await tx.db
      .selectFrom("jobs")
      .select("id")
      .where("state", "=", "queued")
      // Visits to pages have places of their own.
      .where("type", "!=", LICENSE_COPY_JOB)
      .limit(1)
      .executeTakeFirst();
    if (!other) return false;
    const next = { ...work, part: work.part + 1 };
    await tx.db
      .updateTable("sidecar_exports")
      .set({ part: next.part, ...touchStamp(tx) })
      .where("id", "=", work.exportId)
      .execute();
    await enqueueJob(tx, EXPORT_JOB, next, keyOf(next));
    return true;
  });
}

/** The running or last export (spec §6.5). */
export interface SidecarExport {
  readonly startedAt: string;
  /** Null while it runs. */
  readonly finishedAt: string | null;
  readonly done: number;
  readonly total: number;
  readonly written: number;
  readonly unchanged: number;
  /** How many sidecars that no export wrote were replaced and kept beside the new ones. */
  readonly originals: number;
  /** The first ones, with a sentence about why. */
  readonly leftOut: readonly {
    readonly packId: string;
    readonly packName: string;
    readonly cause: ExportCause;
    readonly reason: string;
  }[];
  readonly moreLeftOut: number;
}

export async function readExport(ctx: Context): Promise<SidecarExport | null> {
  return inSnapshot(ctx, async (tx) => {
    const row = await tx.db
      .selectFrom("sidecar_exports")
      .select(["started_at", "finished_at", "updated_at"])
      .executeTakeFirst();
    if (!row) return null;
    const isRunning = (await findRunning(tx)) !== null;
    const packs = await tx.db
      .selectFrom("sidecar_export_packs")
      .innerJoin("packs", "packs.id", "sidecar_export_packs.pack_id")
      .select(["packs.id as packId", "packs.name as packName", "outcome", "reason"])
      .select("kept_original")
      .select("sidecar_export_packs.updated_at as at")
      .execute();
    const count = (outcome: string): number =>
      packs.filter((pack) => pack.outcome === outcome).length;
    const leftOut = packs.filter(
      (pack) => pack.outcome === "left_out" || (pack.outcome === null && !isRunning),
    );
    return {
      startedAt: row.started_at,
      // One whose job failed will not go on by itself.
      finishedAt:
        row.finished_at ??
        (isRunning
          ? null
          : ([row.updated_at, ...packs.map((pack) => pack.at)].sort().at(-1) ?? null)),
      done: packs.length - packs.filter((pack) => pack.outcome === null).length,
      total: packs.length,
      written: count("written"),
      unchanged: count("unchanged"),
      originals: packs.filter((pack) => pack.kept_original === 1).length,
      leftOut: sortNaturally(leftOut, (pack) => pack.packName)
        .slice(0, MAX_LEFT_OUT)
        .map(({ packId, packName, reason }) => {
          const sentence = reason ?? EXPORT_SENTENCES.ended;
          return { packId, packName, cause: causeOf(sentence), reason: sentence };
        }),
      moreLeftOut: Math.max(0, leftOut.length - MAX_LEFT_OUT),
    };
  });
}

/** Whether a person dismissed that the claims of a sidecar were not trusted (AC-S27). */
export async function areClaimsDismissed({ db }: Context, claimedAt: string): Promise<boolean> {
  const row = await db
    .selectFrom("inbox_dismissals")
    .select(sql<number>`fingerprint >= ${claimedAt}`.as("isDismissed"))
    .where("item_key", "=", LOST_CLAIMS_KEY)
    .executeTakeFirst();
  return row?.isDismissed === 1;
}
