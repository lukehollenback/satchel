import { type Selectable, sql } from "kysely";

import { auditStamp, type Context, touchStamp } from "../context.ts";
import { inTransaction } from "../db/database.ts";
import type { ArchivesTable } from "../db/schema.ts";
import { isVersionVariant } from "../rules/updates.ts";
import { NotFoundError } from "./errors.ts";
import { enqueueJob, restartJobCount } from "./jobs.ts";
import {
  assertPackExists,
  createStagedPack,
  moveRootPath,
  setPackStatus,
  unreservedRootPath,
} from "./packs.ts";

export const IMPORT_JOB = "import-archive";

/** The archive is in a state in which a person cannot decide this about it. Nothing was changed. */
export class ArchiveStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArchiveStateError";
  }
}

export type ArchiveKind = "archive" | "folder";
export type ArchiveState = "queued" | "held" | "imported" | "ignored" | "failed";

/** What a cheap look at the disk says about an archive, enough to notice a change. */
export interface ArchiveStats {
  readonly size: number;
  readonly fileCount: number;
  readonly mtimeMs: number;
}

export interface SeenArchive extends ArchiveStats {
  readonly path: string;
  readonly kind: ArchiveKind;
  readonly sha256: string;
  readonly sidecarPath: string | null;
}

/** The report is left out, because a scan reads every archive and reports can be long. */
export type ArchiveRow = Omit<Selectable<ArchivesTable>, "report">;

const ARCHIVE_COLUMNS = [
  "id",
  "path",
  "kind",
  "sha256",
  "size",
  "mtime_ms",
  "file_count",
  "first_seen_at",
  "state",
  "error",
  "failure",
  "failed_at",
  "kept_folders",
  "sidecar_path",
  "sidecar_sha256",
  "sidecar_pending",
  "sidecar_listed",
  "sidecar_noted_at",
  "sidecar_refused",
  "sidecar_error",
  "sidecar_trust",
  "sidecar_claims_at",
  "sidecar_writing",
  "sidecar_hidden",
  "sidecar_replaced",
  "pack_id",
  "possible_update_of",
  "held_files",
  "held_same_files",
  "created_at",
  "created_by",
  "updated_at",
  "updated_by",
] as const satisfies readonly (keyof ArchiveRow)[];

export function listArchives(ctx: Context): Promise<ArchiveRow[]> {
  return ctx.db.selectFrom("archives").select(ARCHIVE_COLUMNS).orderBy("id").execute();
}

export function findArchiveByHash(ctx: Context, sha256: string): Promise<ArchiveRow | undefined> {
  return ctx.db
    .selectFrom("archives")
    .select(ARCHIVE_COLUMNS)
    .where("sha256", "=", sha256)
    .executeTakeFirst();
}

/** The archive that an imported pack came from. */
export async function findArchiveOfPack(ctx: Context, packId: string): Promise<ArchiveRow> {
  const row = await ctx.db
    .selectFrom("archives")
    .select(ARCHIVE_COLUMNS)
    .where("pack_id", "=", packId)
    .where("state", "=", "imported")
    .orderBy("id")
    .executeTakeFirst();
  if (row) return row;
  await assertPackExists(ctx, packId);
  throw new ArchiveStateError(`The pack "${packId}" is not imported.`);
}

/** The archive at a path that failed or is held, which new content at that path replaces. */
export function findReplaceableArchive(
  ctx: Context,
  path: string,
): Promise<ArchiveRow | undefined> {
  return ctx.db
    .selectFrom("archives")
    .select(ARCHIVE_COLUMNS)
    .where("path", "=", path)
    .where("state", "in", ["failed", "held"])
    .orderBy("id", "desc")
    .executeTakeFirst();
}

/** Queues the import of an archive. The caller must wake the runner after the commit. */
export async function enqueueImport(ctx: Context, archiveId: string): Promise<void> {
  await enqueueJob(ctx, IMPORT_JOB, { archiveId }, importKey(archiveId));
}

/** Queues it as new work, so what interrupted earlier imports of the archive no longer counts. */
async function enqueueNewImport(ctx: Context, archiveId: string): Promise<void> {
  await enqueueImport(ctx, archiveId);
  await restartJobCount(ctx, importKey(archiveId));
}

function importKey(archiveId: string): string {
  return `${IMPORT_JOB}:${archiveId}`;
}

/** Records an archive nobody has seen before, with its staged pack and its import job. */
export async function addArchive(
  ctx: Context,
  seen: SeenArchive,
  packName: string,
): Promise<string> {
  return inTransaction(ctx, async (tx) => {
    const id = tx.newId();
    const packId = await createStagedPack(tx, packName, id);
    await tx.db
      .insertInto("archives")
      .values({
        id,
        kind: seen.kind,
        pack_id: packId,
        first_seen_at: tx.now().toISOString(),
        ...seenColumns(seen),
        ...auditStamp(tx),
      })
      .execute();
    await enqueueImport(tx, id);
    await tx.events.record(tx, {
      type: "archive.queued",
      entity: "archive",
      entityId: id,
      payload: { path: seen.path },
    });
    return id;
  });
}

/** Points an archive at where and how it was last seen. Its content is the same. */
export async function updateArchiveLocation(
  ctx: Context,
  id: string,
  seen: SeenArchive,
): Promise<void> {
  await inTransaction(ctx, async (tx) => {
    const { path } = await getImportTarget(tx, id);
    await tx.db
      .updateTable("archives")
      .set({ ...seenColumns(seen), ...touchStamp(tx) })
      .where("id", "=", id)
      .execute();
    if (path === seen.path) return;
    await tx.events.record(tx, {
      type: "archive.moved",
      entity: "archive",
      entityId: id,
      payload: { from: path, to: seen.path },
    });
  });
}

/** Gives a failed or held archive new content. It starts over, so any earlier verdict is dropped. */
export async function replaceArchiveContent(
  ctx: Context,
  id: string,
  seen: SeenArchive,
): Promise<void> {
  await inTransaction(ctx, async (tx) => {
    await tx.db
      .updateTable("archives")
      .set({
        ...seenColumns(seen),
        kind: seen.kind,
        state: "queued",
        possible_update_of: null,
        ...NO_VERDICT,
        ...touchStamp(tx),
      })
      .where("id", "=", id)
      .execute();
    await enqueueNewImport(tx, id);
    await tx.events.record(tx, {
      type: "archive.replaced",
      entity: "archive",
      entityId: id,
      payload: { path: seen.path },
    });
  });
}

function seenColumns(seen: SeenArchive) {
  return {
    path: seen.path,
    sha256: seen.sha256,
    size: seen.size,
    file_count: seen.fileCount,
    mtime_ms: seen.mtimeMs,
    sidecar_path: seen.sidecarPath,
  };
}

/** Everything the import job needs to know about an archive and its pack. */
export interface ImportTarget extends ArchiveRow {
  readonly packId: string;
  readonly packName: string;
  readonly packSlug: string;
  readonly packStatus: string;
  readonly rootPath: string;
  readonly collectionSlug: string | null;
}

export async function getImportTarget(ctx: Context, archiveId: string): Promise<ImportTarget> {
  const archive = await ctx.db
    .selectFrom("archives")
    .select(ARCHIVE_COLUMNS)
    .where("id", "=", archiveId)
    .executeTakeFirst();
  if (!archive) {
    throw new NotFoundError("archive", archiveId);
  }
  const pack = await ctx.db
    .selectFrom("packs")
    .leftJoin("collections", "collections.id", "packs.collection_id")
    .select([
      "packs.id as packId",
      "packs.name as packName",
      "packs.slug as packSlug",
      "packs.status as packStatus",
      "packs.root_path as rootPath",
      "collections.slug as collectionSlug",
    ])
    .where("packs.id", "=", archive.pack_id)
    .executeTakeFirstOrThrow();
  return { ...archive, ...pack };
}

export interface PathAndSize {
  readonly path: string;
  readonly size: number;
}

/** The pack that an archive may be a new version of, and how much of the archive is the same. */
export interface PossibleUpdate {
  readonly packId: string;
  /** Files of the archive that the pack has too, with the same path and size. */
  readonly sameFiles: number;
  /** All files of the archive. */
  readonly files: number;
}

/** What an archive has that is neither failed nor held. */
const NO_VERDICT = {
  error: null,
  failure: null,
  failed_at: null,
  held_files: null,
  held_same_files: null,
} as const;

/**
 * The imported pack an archive may be a new version of, or null (spec §5.1). It matches on the
 * filename first, then on more than half of both file lists having the same path and size.
 */
export async function findPossibleUpdate(
  ctx: Context,
  archivePath: string,
  files: readonly PathAndSize[],
): Promise<PossibleUpdate | null> {
  const imported = await ctx.db
    .selectFrom("archives")
    .select(["path", "pack_id"])
    .where("state", "=", "imported")
    .orderBy("id", "desc")
    .execute();
  const sameName = imported.find((other) => isVersionVariant(other.path, archivePath));
  const overlaps = await listOverlaps(ctx, files);
  if (sameName?.pack_id) {
    const { pack_id: packId } = sameName;
    const sameFiles = overlaps.find((overlap) => overlap.pack_id === packId)?.shared ?? 0;
    return { packId, sameFiles, files: files.length };
  }
  for (const { pack_id: packId, shared } of overlaps) {
    if (shared * 2 <= files.length) break;
    const { total } = await ctx.db
      .selectFrom("files")
      .select((eb) => eb.fn.countAll<number>().as("total"))
      .where("pack_id", "=", packId)
      .executeTakeFirstOrThrow();
    if (shared * 2 > total) return { packId, sameFiles: shared, files: files.length };
  }
  return null;
}

/** How many of these files each pack has, the most first. Packs that have none are left out. */
async function listOverlaps(
  ctx: Context,
  files: readonly PathAndSize[],
): Promise<readonly { readonly pack_id: string; readonly shared: number }[]> {
  if (files.length === 0) return [];
  // The list travels as one JSON value, and CROSS JOIN keeps it on the outside, so each entry is a
  // lookup in the (rel_path, size) index however many files the library holds.
  const list = JSON.stringify(files.map((file) => [file.path, file.size]));
  const { rows } = await sql<{ pack_id: string; shared: number }>`
    SELECT files.pack_id, count(*) AS shared
    FROM json_each(${list}) AS entry
    CROSS JOIN files
      ON files.rel_path = entry.value ->> 0 AND files.size = entry.value ->> 1
    GROUP BY files.pack_id
    ORDER BY shared DESC, files.pack_id DESC
  `.execute(ctx.db);
  return rows;
}

export interface ImportOutcome {
  readonly report: { readonly warnings: readonly string[] };
  readonly possibleUpdateOf: string | null;
}

export async function markArchiveImported(
  ctx: Context,
  id: string,
  outcome: ImportOutcome,
): Promise<void> {
  await ctx.db
    .updateTable("archives")
    .set({
      state: "imported",
      ...NO_VERDICT,
      report: JSON.stringify(outcome.report),
      possible_update_of: outcome.possibleUpdateOf,
      ...touchStamp(ctx),
    })
    .where("id", "=", id)
    .execute();
}

export interface ImportFailure {
  readonly message: string;
  /** Why the archive itself was not usable, or null for any other failure. */
  readonly reason: "source_missing" | "source_changed" | null;
}

/**
 * Makes sure this run may still write the result of its import: the archive is unfinished, holds
 * the same content, and its pack still points to the folder this run filled.
 */
export async function assertImportIsCurrent(
  ctx: Context,
  target: ImportTarget,
  rootPath: string,
): Promise<void> {
  const current = await getImportTarget(ctx, target.id);
  const isCurrent =
    isUnfinished(current) && current.sha256 === target.sha256 && current.rootPath === rootPath;
  if (!isCurrent) {
    throw new Error(`The archive "${target.id}" was changed by something else during its import.`);
  }
}

/** True while an import may still run for the archive. Any other state is a final decision. */
export function isUnfinished(archive: ArchiveRow): boolean {
  return archive.state === "queued" || archive.state === "failed";
}

/**
 * Records why an import stopped. `rootPath` is where the pack now points: its unused placeholder
 * once nothing of it is left on disk.
 */
export async function markArchiveFailed(
  ctx: Context,
  target: ImportTarget,
  failure: ImportFailure,
  rootPath: string,
): Promise<void> {
  await inTransaction(ctx, async (tx) => {
    await endUnfinished(tx, target, {
      ...NO_VERDICT,
      state: "failed",
      error: failure.message,
      failure: failure.reason,
      failed_at: tx.now().toISOString(),
    });
    await moveRootPath(tx, target.packId, rootPath);
    await tx.events.record(tx, {
      type: "archive.failed",
      entity: "archive",
      entityId: target.id,
      payload: { error: failure.message },
    });
  });
}

/** Leaves an archive waiting for a person to decide about a possible update. */
export async function holdArchive(
  ctx: Context,
  target: ImportTarget,
  { packId: possibleUpdateOf, sameFiles, files }: PossibleUpdate,
  rootPath: string,
): Promise<void> {
  await inTransaction(ctx, async (tx) => {
    await endUnfinished(tx, target, {
      ...NO_VERDICT,
      state: "held",
      possible_update_of: possibleUpdateOf,
      held_files: files,
      held_same_files: sameFiles,
    });
    await moveRootPath(tx, target.packId, rootPath);
    await tx.events.record(tx, {
      type: "archive.held",
      entity: "archive",
      entityId: target.id,
      payload: { possibleUpdateOf },
    });
  });
}

/** Changes an archive only while it is unfinished, so a late failure cannot undo an import. */
async function endUnfinished(
  ctx: Context,
  target: ImportTarget,
  values: { readonly state: ArchiveState; readonly possible_update_of?: string } & Pick<
    ArchiveRow,
    keyof typeof NO_VERDICT
  >,
): Promise<void> {
  const current = await getImportTarget(ctx, target.id);
  if (!isUnfinished(current)) {
    throw new Error(`The archive "${target.id}" is already ${current.state}.`);
  }
  await ctx.db
    .updateTable("archives")
    .set({ ...values, ...touchStamp(ctx) })
    .where("id", "=", target.id)
    .execute();
}

/** Moves an archive from a state it must be in to queued, with a job. `type` is that of the event. */
async function requeueArchive(
  ctx: Context,
  id: string,
  from: readonly ArchiveState[],
  type: "archive.retried" | "archive.released",
): Promise<void> {
  await inTransaction(ctx, async (tx) => {
    await changeState(tx, id, from, "queued");
    await enqueueNewImport(tx, id);
    await tx.events.record(tx, { type, entity: "archive", entityId: id });
  });
}

async function changeState(
  ctx: Context,
  id: string,
  from: readonly ArchiveState[],
  to: ArchiveState,
): Promise<void> {
  const result = await ctx.db
    .updateTable("archives")
    .set({ state: to, ...NO_VERDICT, ...touchStamp(ctx) })
    .where("id", "=", id)
    .where("state", "in", from)
    .executeTakeFirst();
  if (result.numUpdatedRows === 0n) {
    // Tells an id that nothing has from an archive that is past this decision.
    await getImportTarget(ctx, id);
    throw new ArchiveStateError(`The archive "${id}" is not ${from.join(" or ")}.`);
  }
}

/** Queues a failed archive again. The caller must wake the runner afterwards. */
export function retryFailedArchive(ctx: Context, id: string): Promise<void> {
  return requeueArchive(ctx, id, ["failed"], "archive.retried");
}

/**
 * Queues a held archive as a pack of its own, also one that was ignored before. Its flag stays,
 * which is what stops a second hold.
 */
export async function importHeldArchive(ctx: Context, id: string): Promise<void> {
  await inTransaction(ctx, async (tx) => {
    await requeueArchive(tx, id, ["held", "ignored"], "archive.released");
    const { packId } = await getImportTarget(tx, id);
    await setPackStatus(tx, packId, "staged");
  });
}

export async function ignoreHeldArchive(ctx: Context, id: string): Promise<void> {
  await inTransaction(ctx, async (tx) => {
    await changeState(tx, id, ["held"], "ignored");
    const { packId } = await getImportTarget(tx, id);
    await setPackStatus(tx, packId, "ignored");
    await tx.events.record(tx, { type: "archive.ignored", entity: "archive", entityId: id });
  });
}

export interface StateCount {
  readonly state: string;
  readonly count: number;
}

export function countArchivesByState(ctx: Context): Promise<StateCount[]> {
  return ctx.db
    .selectFrom("archives")
    .select((eb) => ["state", eb.fn.countAll<number>().as("count")])
    .groupBy("state")
    .orderBy("state")
    .execute();
}

/**
 * Gives up the folder reserved for an archive's pack, because something else is in it. The folder
 * is remembered until the import's report can name it, however many runs that takes.
 */
export async function giveUpFolder(
  ctx: Context,
  target: ImportTarget,
  rootPath: string,
): Promise<void> {
  await inTransaction(ctx, async (tx) => {
    const folders = [...(await listKeptFolders(tx, target.id)), rootPath];
    await tx.db
      .updateTable("archives")
      .set({ kept_folders: JSON.stringify(folders), ...touchStamp(tx) })
      .where("id", "=", target.id)
      .execute();
    await moveRootPath(tx, target.packId, unreservedRootPath(target.id));
  });
}

/** The folders that imports of this archive gave up, oldest first. */
export async function listKeptFolders(ctx: Context, id: string): Promise<readonly string[]> {
  const { kept_folders } = await ctx.db
    .selectFrom("archives")
    .select("kept_folders")
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
  return parseKeptFolders(kept_folders);
}

/** Reads the column `kept_folders`. A folder can be in it more than once. */
export function parseKeptFolders(json: string): readonly string[] {
  return JSON.parse(json);
}

/** Adds a warning to the report of an imported archive, unless it is there already. */
export async function addReportWarning(ctx: Context, id: string, warning: string): Promise<void> {
  await inTransaction(ctx, async (tx) => {
    const text = await getArchiveReport(tx, id);
    if (text === null) throw new Error(`The archive "${id}" has no report.`);
    const report = JSON.parse(text) as { readonly warnings: readonly string[] };
    if (report.warnings.includes(warning)) return;
    const changed = { ...report, warnings: [...report.warnings, warning] };
    await tx.db
      .updateTable("archives")
      .set({ report: JSON.stringify(changed), ...touchStamp(tx) })
      .where("id", "=", id)
      .execute();
    await tx.events.record(tx, {
      type: "archive.warned",
      entity: "archive",
      entityId: id,
      payload: { warning },
    });
  });
}

/** The stored report of one archive, as JSON text. */
export async function getArchiveReport(ctx: Context, id: string): Promise<string | null> {
  const row = await ctx.db
    .selectFrom("archives")
    .select("report")
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
  return row.report;
}
