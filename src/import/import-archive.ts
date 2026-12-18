import { lstat, mkdir, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, join, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { z } from "zod";

import {
  ArchiveError,
  copyFolderPack,
  type ExtractOptions,
  extractArchive,
  listArchive,
} from "../archive/extract.ts";
import { hashFolder } from "../archive/hash.ts";
import type { Config } from "../config.ts";
import { type Context, IMPORTER, withActor } from "../context.ts";
import { inTransaction } from "../db/database.ts";
import type { JobHandler } from "../jobs/job-runner.ts";
import { ARCHIVE_EXTENSIONS, slugify } from "../paths.ts";
import {
  addReportWarning,
  assertImportIsCurrent,
  findPossibleUpdate,
  getImportTarget,
  giveUpFolder,
  holdArchive,
  IMPORT_JOB,
  type ImportFailure,
  type ImportTarget,
  ignoreHeldArchive,
  importHeldArchive,
  isUnfinished,
  listKeptFolders,
  markArchiveFailed,
  markArchiveImported,
  type PathAndSize,
} from "../query/archives.ts";
import { insertEvidence, insertPackContents, type NewEvidence } from "../query/assets.ts";
import {
  refreshPackStatus,
  TEMP_FOLDER,
  tryReserveRootPath,
  unreservedRootPath,
} from "../query/packs.ts";
import { isLicenseFile } from "../rules/evidence.ts";
import { holdsOnlyMarkedFiles, markerName, removeMarker, writeMarker } from "./import-marker.ts";
import { findOnDisk, pathExists, removeFolderInside, walkFiles } from "./library-files.ts";
import { mapConcurrent } from "./map-concurrent.ts";
import { type AssetDraft, planAssets } from "./plan-assets.ts";
import { type ProbedFile, probeFile } from "./probe.ts";
import { matchesRow, takeSnapshot } from "./snapshot.ts";

/** What one import did. It is stored on the archive and shown to the person. */
export interface ImportReport {
  readonly files: number;
  /** Assets that can be searched. Those that are not assets count as `ignored`. */
  readonly assets: number;
  readonly animations: number;
  readonly ignored: number;
  readonly warnings: readonly string[];
}

const PROBES_PER_JOB_SLOT = 8;
const NO_COLLECTION_FOLDER = "unsorted";
const DOWNLOADS_FOLDER = "downloads";

/** A reason for a person to read, as opposed to a fault in the program or the machine. */
class ImportError extends Error {
  readonly reason: ImportFailure["reason"];

  constructor(message: string, reason: ImportFailure["reason"] = null) {
    super(message);
    this.reason = reason;
  }
}

/** Stops an import until a person decides about a possible update of `packId`. */
class NeedsDecision extends Error {
  readonly packId: string;

  constructor(packId: string) {
    super("The archive may be a new version of a pack in the library.");
    this.packId = packId;
  }
}

/** One run of the import job. */
interface ImportRun {
  readonly ctx: Context;
  readonly config: Config;
  readonly target: ImportTarget;
  readonly tempFolder: string;
  /** The path reserved for the pack, by this run or by one that crashed. */
  rootPath: string | null;
}

/**
 * Imports one queued archive. The caller must hold the library lock, so no other process works on
 * the same archive. It is safe to run again after a crash at any point, because of the order of
 * its steps:
 *
 * 1. Remove what an earlier run of this import left behind.
 * 2. Reserve the pack's folder in the database. The pack stays `staged`.
 * 3. Extract into `.satchel-tmp/<archiveId>`, then hash, probe and plan there.
 * 4. Put a marker file that lists the pack's files into that folder, and rename the folder to the
 *    reserved path.
 * 5. Write every row, the report and the final status in one transaction.
 * 6. Remove the marker file.
 *
 * The rename and the transaction cannot be one step, so the rename comes first: a crash between
 * them leaves a folder without rows, which a later run can recognize and remove. The other order
 * would leave an imported pack without files.
 *
 * A reservation alone does not prove whose folder is at the path, because a person may have put
 * something there since, or added files to the pack. A folder is removed only when its marker
 * lists everything in it. Any other folder is left alone, the pack takes the next free name, and
 * the report says so. The marker is there before the folder has its final name, and goes only
 * after the rows exist. A folder is moved back to `.satchel-tmp` before it is deleted, so a crash
 * halfway never leaves a part of it behind.
 */
export async function importArchive(
  ctx: Context,
  config: Config,
  archiveId: string,
): Promise<void> {
  const importer = withActor(ctx, IMPORTER);
  const target = await getImportTarget(importer, archiveId);
  // The job of a finished import runs again when it crashed after the transaction.
  if (target.state === "imported") return finishImport(importer, config, target, target.rootPath);
  // Held and ignored archives wait for a person.
  if (!isUnfinished(target)) return;
  if (target.packStatus !== "staged") {
    throw new Error(`The pack "${target.packId}" was already imported.`);
  }
  const run: ImportRun = {
    ctx: importer,
    config,
    target,
    tempFolder: join(config.libraryRoot, TEMP_FOLDER, target.id),
    rootPath: target.rootPath === unreservedRootPath(target.id) ? null : target.rootPath,
  };
  let rootPath: string;
  try {
    rootPath = await runImport(run);
  } catch (error) {
    await endImport(run, error);
    return;
  }
  await finishImport(importer, config, target, rootPath);
}

/** Removes the marker of a pack whose rows exist. The import is a success even if that fails. */
async function finishImport(
  ctx: Context,
  config: Config,
  target: ImportTarget,
  rootPath: string,
): Promise<void> {
  if (await removeMarker(join(config.libraryRoot, rootPath), target.id)) return;
  await addReportWarning(
    ctx,
    target.id,
    `The file "${markerName(target.id)}" could not be removed from the pack's folder after the import. It does no harm, and later scans remove it.`,
  );
}

/** Cleans up after an import that stopped, and records it as held or failed. */
async function endImport(run: ImportRun, error: unknown): Promise<void> {
  const { ctx, config, target } = run;
  if (!isUnfinished(await getImportTarget(ctx, target.id))) {
    // Whatever is on disk now belongs to the finished import.
    throw new Error(`The archive "${target.id}" was finished by something else.`, { cause: error });
  }
  let cleanupProblem: string | null = null;
  try {
    await discardFolders(run);
  } catch (problem) {
    cleanupProblem = `Its unfinished files could not be removed. ${describeError(problem, config)}`;
  }
  // A folder that could not be removed stays reserved, so the next run looks there again.
  const rootPath = (cleanupProblem && run.rootPath) ?? unreservedRootPath(target.id);
  if (error instanceof NeedsDecision && cleanupProblem === null) {
    return holdArchive(ctx, target, error.packId, rootPath);
  }
  const message = [describeError(error, config), cleanupProblem].filter(Boolean).join(" ");
  const reason = error instanceof ImportError ? error.reason : null;
  await markArchiveFailed(ctx, target, { message, reason }, rootPath);
  throw new Error(message, { cause: error });
}

/** Does the work and returns the folder the pack ended up in. Nothing may follow its commit. */
async function runImport(run: ImportRun): Promise<string> {
  const { ctx, config, target } = run;
  const extractOptions: ExtractOptions = {
    limits: { maxBytes: config.extractMaxBytes, maxFiles: config.extractMaxFiles },
    sevenZipPath: config.sevenZipPath,
  };
  // This comes before anything that can stop the import, or a moved folder could stay orphaned.
  await discardFolders(run);
  const source = await locateSource(run);

  // A folder is listed by its scan, and compared by content in the last step.
  const listed = target.kind === "archive" ? await listArchive(source, extractOptions) : null;
  // A flag that is already set means a person chose to import this archive.
  let possibleUpdateOf =
    target.possible_update_of ?? (await checkForUpdate(ctx, target, listed ?? []));

  run.rootPath = await reserveFolder(run);
  const extract = target.kind === "archive" ? extractArchive : copyFolderPack;
  const extraction = await extract(source, run.tempFolder, extractOptions);
  await assertMarkerNameIsFree(run);
  const extracted = await listExtracted(run);
  assertAllExtracted(extracted, listed, target);
  const { files, warnings } = await probeFiles(run, extracted);
  // What was extracted must be what was hashed, or the archive would be known by a wrong hash.
  await assertSourceUnchanged(run, source);

  const drafts = planAssets(files, target.packName);
  const rootPath = await moveIntoPlace(run, extracted);

  await inTransaction(ctx, async (tx) => {
    await assertImportIsCurrent(tx, target, rootPath);
    // Imports run side by side, and nested archives are only listed once extracted. This second
    // check sees every pack committed so far, and the whole list of files.
    possibleUpdateOf ??= await checkForUpdate(tx, target, files);
    const fileIds = await insertPackContents(tx, target.packId, drafts.map(toNewAsset), files);
    await insertEvidence(tx, target.packId, collectEvidence(files, fileIds));
    await refreshPackStatus(tx, target.packId);
    const report = createReport(files, drafts, [
      ...(await listKeptFolders(tx, target.id)).map(keptFolderWarning),
      ...extraction.warnings,
      ...warnings,
    ]);
    await markArchiveImported(tx, target.id, { report, possibleUpdateOf });
    await tx.events.record(tx, {
      type: "pack.imported",
      entity: "pack",
      entityId: target.packId,
      payload: { files: report.files, assets: report.assets, warnings: report.warnings.length },
    });
  });
  return rootPath;
}

/** Finds the archive in `downloads/` and makes sure it still looks like what was hashed. */
async function locateSource({ config, target }: ImportRun): Promise<string> {
  const kind = target.kind === "folder" ? "folder" : "archive";
  const source = await findOnDisk(config.downloadsDir, target.path);
  if (source === null) {
    throw new ImportError(
      `"${target.path}" is no longer in the downloads folder. It is tried again when it returns.`,
      "source_missing",
    );
  }
  if (!matchesRow(target, await takeSnapshot(config.downloadsDir, target.path, kind))) {
    throw sourceChanged(target);
  }
  return source;
}

async function assertSourceUnchanged(run: ImportRun, source: string): Promise<void> {
  await locateSource(run);
  // Renaming a file inside a folder changes neither sizes nor times, only the hash.
  const { kind, sha256 } = run.target;
  if (kind === "folder" && (await hashFolder(source)).sha256 !== sha256) {
    throw sourceChanged(run.target);
  }
}

function sourceChanged(target: ImportTarget): ImportError {
  return new ImportError(
    `"${target.path}" changed after it was scanned. The next scan tries it again.`,
    "source_changed",
  );
}

/** Returns the pack this may be an update of, and stops unless a sidecar speaks for the archive. */
async function checkForUpdate(
  ctx: Context,
  target: ImportTarget,
  files: readonly PathAndSize[],
): Promise<string | null> {
  const packId = await findPossibleUpdate(ctx, target.path, files);
  if (packId !== null && target.sidecar_path === null) throw new NeedsDecision(packId);
  return packId;
}

/** Gives the pack a library folder that no other pack holds and that is not on disk yet. */
async function reserveFolder({ ctx, config, target }: ImportRun): Promise<string> {
  const wanted = `${collectionFolder(target.collectionSlug)}/${target.packSlug}`;
  for (let attempt = 1; ; attempt += 1) {
    const rootPath = attempt === 1 ? wanted : `${wanted}-${attempt}`;
    if (await pathExists(join(config.libraryRoot, rootPath))) continue;
    if (await tryReserveRootPath(ctx, target.packId, rootPath)) return rootPath;
  }
}

/** A collection's folder. `downloads` belongs to the person, so no collection may use it. */
function collectionFolder(slug: string | null): string {
  if (slug === null) return NO_COLLECTION_FOLDER;
  const folder = slugify(slug);
  return folder === DOWNLOADS_FOLDER ? `${folder}-2` : folder;
}

function keptFolderWarning(folder: string): string {
  return `The folder "${folder}" was left alone, because Satchel cannot prove that an unfinished import made everything in it.`;
}

/** A pack's own file with the marker's name would be overwritten by the marker, and then lost. */
async function assertMarkerNameIsFree({ target, tempFolder }: ImportRun): Promise<void> {
  const name = markerName(target.id);
  if (!(await pathExists(join(tempFolder, name)))) return;
  throw new ImportError(
    `The pack holds "${name}", a name that Satchel needs for a file of its own. Rename it in the original.`,
  );
}

/** Every extracted file with its size, ordered by path. */
async function listExtracted({ target, tempFolder }: ImportRun): Promise<readonly PathAndSize[]> {
  const files: PathAndSize[] = [];
  for await (const path of walkFiles(tempFolder)) {
    if (path === markerName(target.id)) continue;
    files.push({ path, size: (await lstat(join(tempFolder, path))).size });
  }
  return files.sort((a, b) => (a.path < b.path ? -1 : 1));
}

/**
 * Compares the extracted files with what the archive promised. A nested archive is listed as one
 * file and gives at least one, so with one of those the count is only a lower bound.
 */
function assertAllExtracted(
  extracted: readonly PathAndSize[],
  listed: readonly PathAndSize[] | null,
  target: ImportTarget,
): void {
  const expected = listed?.length ?? target.file_count;
  const isExact = listed?.every((file) => !isArchivePath(file.path)) ?? false;
  if (extracted.length < expected || (isExact && extracted.length !== expected)) {
    throw filesChanged();
  }
}

function isArchivePath(path: string): boolean {
  return (ARCHIVE_EXTENSIONS as readonly string[]).includes(extname(path).toLowerCase());
}

function filesChanged(): ImportError {
  return new ImportError("The extracted files changed while they were being imported.");
}

async function probeFiles(
  run: ImportRun,
  extracted: readonly PathAndSize[],
): Promise<{
  readonly files: readonly ProbedFile[];
  readonly warnings: readonly string[];
}> {
  const limit = run.config.jobConcurrency * PROBES_PER_JOB_SLOT;
  const results = await mapConcurrent(extracted, limit, ({ path }) =>
    probeFile(run.tempFolder, path),
  );
  return {
    files: results.map((result) => result.file),
    warnings: results.flatMap((result) => result.warning ?? []),
  };
}

/** Marks the extracted folder and renames it to the reserved path, or to the next free one. */
async function moveIntoPlace(run: ImportRun, extracted: readonly PathAndSize[]): Promise<string> {
  for (;;) {
    const rootPath = run.rootPath ?? (await reserveFolder(run));
    run.rootPath = rootPath;
    const destination = join(run.config.libraryRoot, rootPath);
    await mkdir(dirname(destination), { recursive: true });
    if (!isDeepStrictEqual(await listExtracted(run), extracted)) throw filesChanged();
    await writeMarker(run.tempFolder, run.target.id, extracted);
    if (await tryRename(run.tempFolder, destination)) return rootPath;
    run.rootPath = null;
  }
}

/** False when something took the destination meanwhile. It belongs to someone else. */
async function tryRename(from: string, to: string): Promise<boolean> {
  // A rename silently replaces an empty folder, so it must not be left to notice one.
  if (await pathExists(to)) return false;
  try {
    await rename(from, to);
    return true;
  } catch (error) {
    if (await pathExists(to)) return false;
    throw error;
  }
}

/**
 * Removes what this archive's import left on disk, in this run or in one that crashed. A folder
 * at the reserved path that may hold anything else is given up instead, without its marker.
 */
async function discardFolders(run: ImportRun): Promise<void> {
  const { ctx, config, target, tempFolder, rootPath } = run;
  const tempRoot = join(config.libraryRoot, TEMP_FOLDER);
  await removeFolderInside(tempRoot, tempFolder);
  if (rootPath === null) return;
  const folder = join(config.libraryRoot, rootPath);
  if (!(await pathExists(folder))) return;
  if (await holdsOnlyMarkedFiles(folder, target.id)) {
    await mkdir(tempRoot, { recursive: true });
    await rename(folder, tempFolder);
    await removeFolderInside(tempRoot, tempFolder);
    return;
  }
  // In this order, a crash in between leaves a reserved folder without a marker, which the next
  // run gives up as well.
  await removeMarker(folder, target.id);
  await giveUpFolder(ctx, target, rootPath);
  run.rootPath = null;
}

/** A sentence for the person. It never names a path outside the library or the archive. */
function describeError(error: unknown, config: Config): string {
  if (error instanceof ArchiveError || error instanceof ImportError) return error.message;
  const { code, message } = error as NodeJS.ErrnoException;
  if (typeof code === "string" && /^E[A-Z0-9]+$/.test(code)) {
    return SYSTEM_ERRORS[code] ?? `The disk reported an error (${code}) during the import.`;
  }
  // The program's own errors may quote a full path, and the rest of it is what helps.
  const text = [config.libraryRoot, config.dataDir, tmpdir()].reduce(
    (result, root) => result.replaceAll(`${root}${sep}`, "").replaceAll(root, "the library"),
    String(message ?? error),
  );
  return `The import stopped unexpectedly: ${/[.!?]$/.test(text) ? text : `${text}.`}`;
}

const SYSTEM_ERRORS: Readonly<Record<string, string>> = {
  ENOSPC: "The disk is full.",
  EACCES: "A file or folder could not be opened, because access was denied.",
  EPERM: "A file or folder could not be changed, because access was denied.",
  EROFS: "The library cannot be written to, because its disk is read-only.",
};

function toNewAsset({ group, name, kind, status }: AssetDraft) {
  return { name, kind, status, primary: group.primary, members: group.members };
}

/** License files, and each distinct web address with the first file that names it. */
function collectEvidence(
  files: readonly ProbedFile[],
  fileIds: ReadonlyMap<string, string>,
): readonly NewEvidence[] {
  const evidence: NewEvidence[] = [];
  const seenUrls = new Set<string>();
  for (const { path, urls } of files) {
    const fileId = fileIds.get(path);
    if (fileId === undefined) continue;
    if (isLicenseFile(path)) evidence.push({ kind: "license_file", fileId, url: null });
    for (const url of urls) {
      if (seenUrls.has(url)) continue;
      seenUrls.add(url);
      evidence.push({ kind: "url", fileId, url });
    }
  }
  return evidence;
}

function createReport(
  files: readonly ProbedFile[],
  drafts: readonly AssetDraft[],
  warnings: readonly string[],
): ImportReport {
  const imported = drafts.filter((draft) => draft.status === "imported");
  return {
    files: files.length,
    assets: imported.length,
    animations: imported.filter((draft) => draft.kind === "animation").length,
    ignored: drafts.length - imported.length,
    warnings,
  };
}

/** A person's answer about a possible update. The caller must wake the runner afterwards. */
export async function releaseHeldArchive(
  ctx: Context,
  archiveId: string,
  decision: "import" | "ignore",
): Promise<void> {
  if (decision === "import") await importHeldArchive(ctx, archiveId);
  else await ignoreHeldArchive(ctx, archiveId);
}

const importPayloadSchema = z.object({ archiveId: z.string() });

/** The job handlers that let a runner import archives. */
export function createImportHandlers(
  ctx: Context,
  config: Config,
): Readonly<Record<string, JobHandler>> {
  return {
    [IMPORT_JOB]: async (payload) => {
      const { archiveId } = importPayloadSchema.parse(payload);
      await importArchive(ctx, config, archiveId);
    },
  };
}
