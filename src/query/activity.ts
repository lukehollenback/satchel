import { sql } from "kysely";

import type { Context } from "../context.ts";
import { type ArchiveState, IMPORT_JOB } from "./archives.ts";
import { PREVIEW_FAILED } from "./previews.ts";
import { RESTORE_JOB } from "./sidecars.ts";

const MAX_WARNINGS_SHOWN = 20;

/**
 * Another text after each change of the library that a page can show (spec §11). Every change
 * records an event, and the newest one is found without reading the others. A preview that failed
 * changes nothing that is shown as text, and one page can cause many, so those do not count.
 */
export async function getLibraryVersion({ db }: Context): Promise<string> {
  const { rows } = await sql<{ version: number }>`
    SELECT rowid AS version FROM events WHERE type <> ${PREVIEW_FAILED} ORDER BY rowid DESC LIMIT 1
  `.execute(db);
  return String(rows[0]?.version ?? 0);
}

export interface RunningJob {
  readonly id: string;
  readonly type: string;
  /** Null for work that is about no archive. */
  readonly archive: { readonly id: string; readonly path: string } | null;
  readonly startedAt: string;
}

export async function listRunningJobs({ db }: Context): Promise<readonly RunningJob[]> {
  const rows = await db
    .selectFrom("jobs")
    .leftJoin("archives", (join) =>
      join.on("archives.id", "=", sql<string>`jobs.payload ->> '$.archiveId'`),
    )
    .select(["jobs.id", "jobs.type", "jobs.updated_at as startedAt"])
    .select(["archives.id as archiveId", "archives.path"])
    .where("jobs.state", "=", "running")
    .orderBy("jobs.id")
    .execute();
  return rows.map(({ archiveId, path, ...job }) => ({
    ...job,
    archive: archiveId === null || path === null ? null : { id: archiveId, path },
  }));
}

export async function countWaitingJobs({ db }: Context): Promise<number> {
  const { total } = await db
    .selectFrom("jobs")
    .select((eb) => eb.fn.countAll<number>().as("total"))
    .where("state", "=", "queued")
    .executeTakeFirstOrThrow();
  return total;
}

/** How the last import of an archive ended. */
export interface RecentImport {
  readonly archiveId: string;
  readonly path: string;
  /** What the archive is now, which a person may have decided since. */
  readonly state: ArchiveState;
  readonly finishedAt: string;
  readonly error: string | null;
  readonly packId: string | null;
  readonly packName: string | null;
  /** Null when the archive was not imported, as are the assets. */
  readonly files: number | null;
  readonly assets: number | null;
  /** The first ones. */
  readonly warnings: readonly string[];
  readonly warningCount: number;
}

interface StoredReport {
  readonly files: number;
  readonly assets: number;
  readonly warnings: readonly string[];
  readonly omittedWarnings?: number;
}

/** The archives whose imports ended last, each once, the newest first. */
export async function listRecentImports(
  { db }: Context,
  limit: number,
): Promise<readonly RecentImport[]> {
  // With max() SQLite takes the other columns from the same row.
  const { rows } = await sql<{
    archiveId: string;
    path: string;
    state: ArchiveState;
    finishedAt: string;
    error: string | null;
    packId: string | null;
    packName: string | null;
    report: string | null;
  }>`
    SELECT archives.id AS "archiveId", archives.path, archives.state, archives.error,
      ended.at AS "finishedAt", packs.id AS "packId", packs.name AS "packName",
      CASE archives.state WHEN 'imported' THEN archives.report END AS report
    FROM (
      SELECT payload ->> '$.archiveId' AS archive_id, max(updated_at) AS at FROM jobs
      WHERE type = ${IMPORT_JOB} AND state IN ('done', 'failed')
      GROUP BY dedupe_key ORDER BY at DESC, archive_id DESC LIMIT ${limit}
    ) AS ended
    JOIN archives ON archives.id = ended.archive_id
    LEFT JOIN packs ON packs.id = archives.pack_id
    ORDER BY ended.at DESC, archives.id DESC
  `.execute(db);
  return rows.map(({ report: text, ...row }) => {
    const report = text === null ? null : (JSON.parse(text) as StoredReport);
    const warnings = report?.warnings ?? [];
    return {
      ...row,
      files: report?.files ?? null,
      assets: report?.assets ?? null,
      warnings: warnings.slice(0, MAX_WARNINGS_SHOWN),
      warningCount: warnings.length + (report?.omittedWarnings ?? 0),
    };
  });
}

/** A pack that was not restored from its sidecar, although a person asked for it (spec §6.4). */
export interface FailedRestore {
  readonly packId: string;
  readonly packName: string;
  readonly failedAt: string;
  readonly error: string;
}

/** The packs whose last restore failed, the newest first. */
export async function listFailedRestores(
  { db }: Context,
  limit: number,
): Promise<readonly FailedRestore[]> {
  // With max() SQLite takes the other columns from the same row.
  const { rows } = await sql<FailedRestore>`
    SELECT packs.id AS "packId", packs.name AS "packName", ended.at AS "failedAt", ended.error
    FROM (
      SELECT payload ->> '$.packId' AS pack_id, max(id) AS id, state, error, updated_at AS at
      FROM jobs WHERE type = ${RESTORE_JOB} AND state IN ('done', 'failed')
      GROUP BY dedupe_key
    ) AS ended
    JOIN packs ON packs.id = ended.pack_id
    WHERE ended.state = 'failed'
    ORDER BY ended.id DESC LIMIT ${limit}
  `.execute(db);
  return rows;
}
