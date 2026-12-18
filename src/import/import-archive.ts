import { mkdir, rename } from "node:fs/promises";
import { dirname, join } from "node:path";

import { z } from "zod";

import {
  ArchiveError,
  copyFolderPack,
  type ExtractOptions,
  extractArchive,
  listArchive,
} from "../archive/extract.ts";
import type { Config } from "../config.ts";
import { type Context, IMPORTER, withActor } from "../context.ts";
import { inTransaction } from "../db/database.ts";
import type { JobHandler } from "../jobs/job-runner.ts";
import { slugify } from "../paths.ts";
import {
  findPossibleUpdate,
  getImportTarget,
  holdArchive,
  IMPORT_JOB,
  type ImportTarget,
  ignoreHeldArchive,
  importHeldArchive,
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
class ImportError extends Error {}

/** Stops an import until a person decides about a possible update of `packId`. */
class NeedsDecision extends Error {
  readonly packId: string;

  constructor(packId: string) {
    super("The archive may be a new version of a pack in the library.");
    this.packId = packId;
  }
}

/** One run of the import job. The folders say what has to be cleaned up if it stops. */
interface ImportRun {
  readonly ctx: Context;
  readonly config: Config;
  readonly target: ImportTarget;
  readonly tempFolder: string;
  /** The reserved path, once there can be something of this pack on disk there. */
  ownRootPath: string | null;
}

/**
 * Imports one queued archive. It is safe to run again after a crash at any point, because of the
 * order of its steps:
 *
 * 1. Reserve the pack's folder in the database. The pack stays `staged`.
 * 2. Extract into `.satchel-tmp/<archiveId>`, then hash, probe and plan there.
 * 3. Rename that folder to the reserved one.
 * 4. Write every row, the report and the final status in one transaction.
 *
 * The rename and the transaction cannot be one step, so the rename comes first: a crash between
 * them leaves a folder without rows, which is harmless and can be recognized. A later run finds the
 * pack still `staged` with its folder reserved, so whatever is in that folder is its own unfinished
 * import, and is replaced. The other order would leave an imported pack without files. Reserving
 * comes before anything is moved, because a folder on disk that nobody reserved belongs to someone
 * else. Nothing may follow step 4, since the import counts as done from then on.
 *
 * An import that fails without a crash removes its folders at once and gives up the reservation, so
 * a retry weeks later cannot mistake a folder someone made in the meantime for its own.
 */
export async function importArchive(
  ctx: Context,
  config: Config,
  archiveId: string,
): Promise<void> {
  const importer = withActor(ctx, IMPORTER);
  const target = await getImportTarget(importer, archiveId);
  // A job can run again after its work was committed. Held and ignored archives wait for a person.
  if (target.state !== "queued" && target.state !== "failed") return;
  if (target.packStatus !== "staged") {
    throw new Error(`The pack "${target.packId}" was already imported.`);
  }
  const run: ImportRun = {
    ctx: importer,
    config,
    target,
    tempFolder: join(config.libraryRoot, TEMP_FOLDER, target.id),
    ownRootPath: null,
  };
  try {
    await runImport(run);
  } catch (error) {
    const cleanupProblem = await discardFolders(run);
    // A folder that could not be removed stays reserved, so the next run still knows it.
    const rootPath = run.ownRootPath ?? unreservedRootPath(target.id);
    if (error instanceof NeedsDecision && cleanupProblem === null) {
      await holdArchive(importer, target, error.packId, rootPath);
      return;
    }
    const message = [describeFailure(error), cleanupProblem].filter(Boolean).join(" ");
    await markArchiveFailed(importer, target, message, rootPath);
    throw new Error(message, { cause: error });
  }
}

async function runImport(run: ImportRun): Promise<void> {
  const { ctx, config, target } = run;
  const extractOptions: ExtractOptions = {
    limits: { maxBytes: config.extractMaxBytes, maxFiles: config.extractMaxFiles },
    sevenZipPath: config.sevenZipPath,
  };
  const source = await locateSource(run);

  // A flag that is already set means a person chose to import this archive.
  let possibleUpdateOf = target.possible_update_of;
  if (possibleUpdateOf === null) {
    // A folder is checked by name here and by content in the last step, after it was copied.
    const listed = target.kind === "archive" ? await listArchive(source, extractOptions) : [];
    possibleUpdateOf = await checkForUpdate(ctx, target, listed);
  }

  const rootPath = await reserveFolder(run);
  await removeTempFolder(run);
  const extract = target.kind === "archive" ? extractArchive : copyFolderPack;
  const extraction = await extract(source, run.tempFolder, extractOptions);
  // What was extracted must be what was hashed, or the archive would be known by a wrong hash.
  await locateSource(run);

  const { files, warnings } = await probeFiles(run);
  const drafts = planAssets(files, target.packName);
  await moveIntoPlace(run, rootPath);

  await inTransaction(ctx, async (tx) => {
    // Imports run side by side, and nested archives are only listed once extracted. This second
    // check sees every pack committed so far, and the whole list of files.
    possibleUpdateOf ??= await checkForUpdate(tx, target, files);
    const fileIds = await insertPackContents(tx, target.packId, drafts.map(toNewAsset), files);
    await insertEvidence(tx, target.packId, collectEvidence(files, fileIds));
    await refreshPackStatus(tx, target.packId);
    const report = createReport(files, drafts, [...extraction.warnings, ...warnings]);
    await markArchiveImported(tx, target.id, { report, possibleUpdateOf });
    await tx.events.record(tx, {
      type: "pack.imported",
      entity: "pack",
      entityId: target.packId,
      payload: { files: report.files, assets: report.assets, warnings: report.warnings.length },
    });
  });
}

/** Finds the archive in `downloads/` and makes sure it is still the content that was hashed. */
async function locateSource({ config, target }: ImportRun): Promise<string> {
  const kind = target.kind === "folder" ? "folder" : "archive";
  const source = await findOnDisk(config.downloadsDir, target.path);
  if (source === null) {
    throw new ImportError(`"${target.path}" is no longer in the downloads folder.`);
  }
  if (!matchesRow(target, await takeSnapshot(config.downloadsDir, target.path, kind))) {
    throw new ImportError(
      `"${target.path}" changed after it was scanned. The next scan picks up the new content.`,
    );
  }
  return source;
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

/** Gives the pack a library folder that no other pack holds and nobody else uses on disk. */
async function reserveFolder(run: ImportRun): Promise<string> {
  const { ctx, config, target } = run;
  if (target.rootPath !== unreservedRootPath(target.id)) {
    // Reserved by a run that crashed, so anything found there is ours to replace.
    run.ownRootPath = target.rootPath;
    return target.rootPath;
  }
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

async function probeFiles(run: ImportRun): Promise<{
  readonly files: readonly ProbedFile[];
  readonly warnings: readonly string[];
}> {
  const paths: string[] = [];
  for await (const path of walkFiles(run.tempFolder)) paths.push(path);
  const limit = run.config.jobConcurrency * PROBES_PER_JOB_SLOT;
  const results = await mapConcurrent(paths.sort(), limit, (path) =>
    probeFile(run.tempFolder, path),
  );
  return {
    files: results.map((result) => result.file),
    warnings: results.flatMap((result) => result.warning ?? []),
  };
}

async function moveIntoPlace(run: ImportRun, rootPath: string): Promise<void> {
  const destination = join(run.config.libraryRoot, rootPath);
  await mkdir(dirname(destination), { recursive: true });
  // Only a crashed run leaves something here. For a new reservation the rename itself refuses a
  // folder that someone filled in the meantime.
  await removeOwnFolder(run);
  await rename(run.tempFolder, destination);
  run.ownRootPath = rootPath;
}

/** Removes this import's extraction folder and nothing else in the temporary folder. */
function removeTempFolder({ config, tempFolder }: ImportRun): Promise<void> {
  return removeFolderInside(join(config.libraryRoot, TEMP_FOLDER), tempFolder);
}

/** Removes what this pack has at its reserved path, if it can have anything there. */
async function removeOwnFolder(run: ImportRun): Promise<void> {
  if (run.ownRootPath === null) return;
  const [folder = "", pack, ...deeper] = run.ownRootPath.split("/");
  const isPackPath = pack !== undefined && deeper.length === 0;
  if (!isPackPath || folder === DOWNLOADS_FOLDER || folder === TEMP_FOLDER) {
    throw new Error(`Refused to delete "${run.ownRootPath}", because it is not a pack's folder.`);
  }
  const { libraryRoot } = run.config;
  await removeFolderInside(join(libraryRoot, folder), join(libraryRoot, run.ownRootPath));
  run.ownRootPath = null;
}

/** Removes what this run left on disk. Returns a sentence about it when that was not possible. */
async function discardFolders(run: ImportRun): Promise<string | null> {
  try {
    await removeOwnFolder(run);
    await removeTempFolder(run);
    return null;
  } catch (error) {
    return `Its unfinished files could not be removed: ${messageOf(error)}`;
  }
}

function describeFailure(error: unknown): string {
  if (error instanceof ArchiveError || error instanceof ImportError) return error.message;
  return `The import stopped unexpectedly: ${messageOf(error)}`;
}

function messageOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return /[.!?]$/.test(message) ? message : `${message}.`;
}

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
