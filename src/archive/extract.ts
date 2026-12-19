import { createReadStream } from "node:fs";
import { type FileHandle, mkdir, mkdtemp, open, rm } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";

import { ARCHIVE_EXTENSIONS, toSafeRelPath } from "../paths.ts";
import { Budget, type ExtractLimits } from "./budget.ts";
import { checkPathSize, createEntryCheck, pathSegments } from "./check-entries.ts";
import { createFolder, PackFolder } from "./pack-folder.ts";
import { PackNames } from "./pack-names.ts";
import { walkFolder } from "./read-folder.ts";
import { openSevenZip } from "./read-seven-zip.ts";
import { openZip } from "./read-zip.ts";
import {
  ArchiveError,
  type ArchiveErrorReason,
  type OpenArchive,
  readChecked,
  type SourceEntry,
  shorten,
  type VisitEntry,
} from "./source.ts";

export { ArchiveError, type ArchiveErrorReason, type ExtractLimits };

/** A file an archive would produce: a safe path, with the wrapper and leftovers already removed. */
export interface ArchiveEntry {
  readonly path: string;
  readonly size: number;
}

export interface ExtractOptions {
  readonly limits: ExtractLimits;
  /** The 7-Zip binary for `.7z` and `.rar`, or null when none is configured. */
  readonly sevenZipPath: string | null;
}

/** How many levels of archive-in-archive are extracted (spec 5.3). Deeper ones stay files. */
const MAX_NESTING = 2;

/** Failures that leave a nested archive as a plain file. Anything else fails the whole import. */
const KEPT_AS_FILE: ReadonlySet<ArchiveErrorReason> = new Set([
  "corrupt",
  "empty",
  "encrypted",
  "tool_missing",
]);

/** State shared by one extraction, including every nested archive in it. */
interface Run {
  readonly options: ExtractOptions;
  readonly budget: Budget;
  /** Holds the nested archives while they are read. */
  readonly staging: string;
  readonly warnings: string[];
  stagedCount: number;
}

/** An archive file, and the name people know it by, since a nested one is read from staging. */
interface ArchiveFile {
  readonly path: string;
  readonly label: string;
}

interface PlannedFile {
  readonly entry: SourceEntry;
  /** Safe path inside the archive's own folder. */
  readonly path: string;
}

/**
 * What an archive would extract to, after every check that needs no writing. Nested archives are
 * listed as files. Paths include the renames that follow from the names themselves, but not those
 * that only the disk can decide, when it treats two more names as equal.
 */
export async function listArchive(
  path: string,
  options: ExtractOptions,
): Promise<readonly ArchiveEntry[]> {
  const file = { path, label: basename(path) };
  const entries: SourceEntry[] = [];
  const budget = new Budget(options.limits);
  const archive = await openArchive(file, options, budget, createEntryCheck(budget, entries));
  await archive.close();
  return listEntries(entries, file.label, budget);
}

/** The same for a folder pack. */
export async function listFolderPack(
  source: string,
  options: ExtractOptions,
): Promise<readonly ArchiveEntry[]> {
  const entries: SourceEntry[] = [];
  const budget = new Budget(options.limits);
  await walkFolder(source, createEntryCheck(budget, entries));
  return listEntries(entries, basename(source), budget);
}

async function listEntries(
  entries: readonly SourceEntry[],
  label: string,
  budget: Budget,
): Promise<readonly ArchiveEntry[]> {
  // Counted as extracting them would be, because the names of deep folders fill the memory too.
  const claim = async (): Promise<true> => {
    budget.startWork();
    return true;
  };
  const names = new PackNames(claim);
  const listed: ArchiveEntry[] = [];
  for (const { entry, path } of planFiles(entries, label)) {
    const name = await names.claimFile(path, claim);
    listed.push({ path: name.path, size: entry.size });
  }
  return listed;
}

/**
 * Extracts an archive into a destination that must not exist. On failure nothing is left. Archives
 * found inside it are staged in a folder beside the destination, which needs as much room as the
 * largest of them and is removed at the end.
 */
export function extractArchive(
  path: string,
  destination: string,
  options: ExtractOptions,
): Promise<{ readonly warnings: readonly string[] }> {
  return withDestination(destination, options, (run, root) =>
    extractInto({ path, label: basename(path) }, new PackFolder(root, "", run.budget), 0, run),
  );
}

/** Copies a folder pack with the same names, limits and nested extraction as an archive. */
export function copyFolderPack(
  source: string,
  destination: string,
  options: ExtractOptions,
): Promise<{ readonly warnings: readonly string[] }> {
  return withDestination(destination, options, async (run, root) => {
    const entries: SourceEntry[] = [];
    await walkFolder(source, createEntryCheck(run.budget, entries));
    await writeFiles(
      planFiles(entries, basename(source)),
      new PackFolder(root, "", run.budget),
      0,
      run,
    );
  });
}

async function withDestination(
  destination: string,
  options: ExtractOptions,
  work: (run: Run, root: string) => Promise<void>,
): Promise<{ readonly warnings: readonly string[] }> {
  const root = resolve(destination);
  await createDestination(root);
  try {
    const staging = await mkdtemp(join(dirname(root), "nested-"));
    const budget = new Budget(options.limits);
    const run: Run = { options, budget, staging, warnings: [], stagedCount: 0 };
    try {
      await work(run, root);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
    return { warnings: run.warnings };
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

async function createDestination(root: string): Promise<void> {
  await mkdir(dirname(root), { recursive: true });
  if (!(await createFolder(root))) {
    throw new Error(`The extraction destination "${root}" already exists.`);
  }
}

function isArchiveName(path: string): boolean {
  return (ARCHIVE_EXTENSIONS as readonly string[]).includes(extname(path).toLowerCase());
}

async function openArchive(
  file: ArchiveFile,
  options: ExtractOptions,
  budget: Budget,
  visit: VisitEntry,
): Promise<OpenArchive> {
  const { path, label } = file;
  if (!isArchiveName(label)) {
    throw new ArchiveError("corrupt", `"${shorten(label)}" is not a supported archive type.`);
  }
  if (extname(label).toLowerCase() === ".zip") return openZip(path, label, visit);
  if (options.sevenZipPath === null) {
    throw new ArchiveError(
      "tool_missing",
      `"${shorten(label)}" needs the 7-Zip binary. Set SEVENZIP_PATH to its location.`,
    );
  }
  return openSevenZip({ tool: options.sevenZipPath, path, label, budget }, visit);
}

/** Files only, leftovers dropped, a single wrapper folder removed, names made safe. */
function planFiles(entries: readonly SourceEntry[], label: string): PlannedFile[] {
  const files = entries
    .map((entry) => ({ entry, segments: pathSegments(entry.path) }))
    .filter((file) => file.segments.length > 0);
  if (files.length === 0) {
    throw new ArchiveError("empty", `"${shorten(label)}" holds no files.`);
  }
  const wrapper = files[0]?.segments[0];
  const hasWrapper = files.every(
    (file) => file.segments.length > 1 && file.segments[0] === wrapper,
  );
  return files.map(({ entry, segments }) => ({
    entry,
    path: toSafeRelPath((hasWrapper ? segments.slice(1) : segments).join("/")),
  }));
}

async function extractInto(
  file: ArchiveFile,
  folder: PackFolder,
  depth: number,
  run: Run,
): Promise<void> {
  const entries: SourceEntry[] = [];
  const check = createEntryCheck(run.budget, entries);
  const archive = await openArchive(file, run.options, run.budget, check);
  try {
    await writeFiles(planFiles(entries, file.label), folder, depth, run);
    await archive.finish();
  } finally {
    await archive.close();
  }
}

async function writeFiles(
  files: readonly PlannedFile[],
  folder: PackFolder,
  depth: number,
  run: Run,
): Promise<void> {
  for (const file of files) {
    checkPathSize(folder.packPath(file.path));
    if (depth < MAX_NESTING && isArchiveName(file.path)) {
      await extractNested(file, folder, depth, run);
    } else {
      await keepFile(file, folder, run);
    }
  }
}

async function keepFile(file: PlannedFile, folder: PackFolder, run: Run): Promise<void> {
  run.budget.startKept();
  const output = await folder.createFile(file.path);
  await writeContents(file.entry, output, (bytes) => run.budget.spendKept(bytes));
}

/** Extracts an archive found inside another, or keeps it as a file when it cannot be read. */
async function extractNested(
  file: PlannedFile,
  folder: PackFolder,
  depth: number,
  run: Run,
): Promise<void> {
  const label = folder.packPath(file.path);
  run.stagedCount += 1;
  const staged = join(run.staging, String(run.stagedCount));
  try {
    // A failure here is one of the containing archive, so it is not caught below.
    run.budget.startWork();
    const output = await open(staged, "wx");
    await writeContents(file.entry, output, (bytes) => run.budget.spendWork(bytes));

    const problem = await tryExtractNested({ path: staged, label }, file.path, folder, depth, run);
    if (problem === null) return;
    run.warnings.push(
      `The nested archive "${shorten(label)}" was kept as a file: ${problem.message}`,
    );
    const entry = { ...file.entry, open: async () => createReadStream(staged) };
    await keepFile({ ...file, entry }, folder, run);
  } finally {
    await rm(staged, { force: true });
  }
}

/** Gives the reason when the archive has to stay a file, after removing all that it wrote. */
async function tryExtractNested(
  archive: ArchiveFile,
  path: string,
  parent: PackFolder,
  depth: number,
  run: Run,
): Promise<ArchiveError | null> {
  const forgetKept = run.budget.markKept();
  const warningCount = run.warnings.length;
  // Removing the extension can leave a name such as "." that has to be made safe again.
  const name = toSafeRelPath(path.slice(0, path.length - extname(path).length));
  const own = await parent.createOwnFolder(name);
  try {
    await extractInto(archive, own.folder, depth + 1, run);
    return null;
  } catch (error) {
    if (!(error instanceof ArchiveError) || !KEPT_AS_FILE.has(error.reason)) throw error;
    await own.remove();
    forgetKept();
    run.warnings.length = warningCount;
    return error;
  }
}

/** Writes one entry to a new file. The file is closed in every case. */
async function writeContents(
  entry: SourceEntry,
  output: FileHandle,
  spendBytes: (count: number) => void,
): Promise<void> {
  try {
    // The file is open before the entry is, and the entry is read as soon as it is open. With a
    // stream for either one, an error could arrive while nothing listens and stop the server.
    for await (const chunk of readChecked(entry, spendBytes)) await output.writeFile(chunk);
  } finally {
    await output.close();
  }
}
