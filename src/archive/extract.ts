import { createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import {
  ARCHIVE_EXTENSIONS,
  isArchiveLeftover,
  normalizeRelPath,
  toSafeRelPath,
} from "../paths.ts";
import { extractSevenZip, listSevenZip } from "./read-seven-zip.ts";
import { openZip } from "./read-zip.ts";
import { ArchiveError, type ArchiveErrorReason, type SourceEntry } from "./source.ts";

export { ArchiveError, type ArchiveErrorReason };

/** A file an archive would produce: a safe path, with the wrapper and leftovers already removed. */
export interface ArchiveEntry {
  readonly path: string;
  readonly size: number;
}

export interface ExtractLimits {
  readonly maxBytes: number;
  readonly maxFiles: number;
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

type ArchiveFormat = "zip" | "seven-zip";

interface Counts {
  files: number;
  bytes: number;
}

/** State shared by one extraction, including every nested archive in it. */
interface Run {
  readonly options: ExtractOptions;
  readonly scratch: string;
  readonly used: Counts;
  readonly warnings: string[];
  readonly claimedFiles: Set<string>;
  readonly claimedFolders: Set<string>;
  stagedCount: number;
}

interface PlannedFile {
  readonly entry: SourceEntry;
  /** Safe path inside the destination, relative to the archive's own root. */
  readonly path: string;
}

interface OpenArchive {
  readonly entries: readonly SourceEntry[];
  /** Entries as they exist on disk once extracted. Same as `entries` for a zip. */
  readonly materialize: () => Promise<readonly SourceEntry[]>;
  readonly close: () => void;
}

/** What an archive would extract to, after every safety check but without writing anything. */
export async function listArchive(
  path: string,
  options: ExtractOptions,
): Promise<readonly ArchiveEntry[]> {
  const run = createRun(options, "");
  const opened = await openArchive(path, formatOf(path), run);
  try {
    checkEntries(opened.entries, remaining(run));
    return planFiles(opened.entries, path).map(({ entry, path }) => ({ path, size: entry.size }));
  } finally {
    opened.close();
  }
}

/** Extracts an archive into a destination that must not exist. On failure nothing is left. */
export function extractArchive(
  path: string,
  destination: string,
  options: ExtractOptions,
): Promise<{ readonly warnings: readonly string[] }> {
  return withDestination(destination, options, async (run, root) => {
    const opened = await openArchive(path, formatOf(path), run);
    try {
      checkEntries(opened.entries, remaining(run));
      const entries = await opened.materialize();
      if (entries !== opened.entries) checkEntries(entries, remaining(run));
      await extractFiles(planFiles(entries, path), "", 0, root, run);
    } finally {
      opened.close();
    }
  });
}

/** Copies a folder pack with the same names, limits and nested extraction as an archive. */
export function copyFolderPack(
  source: string,
  destination: string,
  options: ExtractOptions,
): Promise<{ readonly warnings: readonly string[] }> {
  return withDestination(destination, options, async (run, root) => {
    const entries = await walkFolder(source);
    checkEntries(entries, remaining(run));
    await extractFiles(planFiles(entries, source), "", 0, root, run);
  });
}

function createRun(options: ExtractOptions, scratch: string): Run {
  return {
    options,
    scratch,
    used: { files: 0, bytes: 0 },
    warnings: [],
    claimedFiles: new Set(),
    claimedFolders: new Set(),
    stagedCount: 0,
  };
}

function remaining(run: Run): Counts {
  const { limits } = run.options;
  return { files: limits.maxFiles - run.used.files, bytes: limits.maxBytes - run.used.bytes };
}

async function withDestination(
  destination: string,
  options: ExtractOptions,
  work: (run: Run, root: string) => Promise<void>,
): Promise<{ readonly warnings: readonly string[] }> {
  const root = resolve(destination);
  await mkdir(dirname(root), { recursive: true });
  // A failure here must not reach the cleanup below, because the folder is not ours yet.
  try {
    await mkdir(root);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(`The extraction destination "${root}" already exists.`, { cause });
    }
    throw cause;
  }
  const scratch = await mkdtemp(join(tmpdir(), "satchel-extract-"));
  const run = createRun(options, scratch);
  try {
    await work(run, root);
    return { warnings: run.warnings };
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

function formatOf(path: string): ArchiveFormat {
  const extension = extname(path).toLowerCase();
  if (extension === ".zip") return "zip";
  if (extension === ".7z" || extension === ".rar") return "seven-zip";
  throw new ArchiveError("corrupt", `"${basename(path)}" is not a supported archive type.`);
}

function isArchiveName(path: string): boolean {
  return (ARCHIVE_EXTENSIONS as readonly string[]).includes(extname(path).toLowerCase());
}

async function openArchive(path: string, format: ArchiveFormat, run: Run): Promise<OpenArchive> {
  if (format === "zip") {
    const zip = await openZip(path);
    return { entries: zip.entries, materialize: async () => zip.entries, close: zip.close };
  }
  const tool = run.options.sevenZipPath;
  if (tool === null) {
    throw new ArchiveError(
      "tool_missing",
      `"${basename(path)}" needs the 7-Zip binary. Set SEVENZIP_PATH to its location.`,
    );
  }
  const entries = await listSevenZip(tool, path);
  return {
    entries,
    close: () => {},
    // The listing is checked first. Extraction then lands in an empty folder that is walked with
    // lstat, because the listing alone cannot prove what 7-Zip wrote.
    materialize: async () => {
      run.stagedCount += 1;
      const staging = join(run.scratch, `seven-zip-${run.stagedCount}`);
      await mkdir(staging);
      await extractSevenZip(tool, path, staging);
      return walkFolder(staging);
    },
  };
}

/** Rejects the whole archive before anything is written for any of its entries. */
function checkEntries(entries: readonly SourceEntry[], allowed: Counts): void {
  let files = 0;
  let bytes = 0;
  for (const entry of entries) {
    if (entry.kind === "link") {
      throw new ArchiveError(
        "link_entry",
        `The entry "${entry.path}" is a link, which is refused.`,
      );
    }
    if (isUnsafePath(entry.path)) {
      throw new ArchiveError("unsafe_path", `The entry "${entry.path}" has an unsafe path.`);
    }
    if (entry.kind === "directory") continue;
    if (entry.encrypted) {
      throw new ArchiveError("encrypted", `The entry "${entry.path}" is password protected.`);
    }
    if (isArchiveLeftover(entry.path)) continue;
    files += 1;
    bytes += entry.size;
  }
  if (files > allowed.files) {
    throw new ArchiveError("too_many_files", `The archive holds more files than the limit allows.`);
  }
  if (bytes > allowed.bytes) {
    throw new ArchiveError("too_large", `The archive expands to more bytes than the limit allows.`);
  }
}

function isUnsafePath(path: string): boolean {
  const normalized = normalizeRelPath(path);
  return (
    normalized.startsWith("/") ||
    /^[A-Za-z]:/.test(normalized) ||
    normalized.includes("\0") ||
    normalized.split("/").includes("..")
  );
}

/** Files only, leftovers dropped, a single wrapper folder removed, names made safe. */
function planFiles(entries: readonly SourceEntry[], archivePath: string): PlannedFile[] {
  const files = entries
    .filter((entry) => entry.kind === "file" && !isArchiveLeftover(entry.path))
    .map((entry) => ({ entry, segments: cleanSegments(entry.path) }))
    .filter((file) => file.segments.length > 0);
  if (files.length === 0) {
    throw new ArchiveError("empty", `"${basename(archivePath)}" holds no files.`);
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

function cleanSegments(path: string): string[] {
  return normalizeRelPath(path)
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".");
}

/**
 * Gives a path a name no earlier entry in the pack has, comparing lowercased so that a
 * case-insensitive disk keeps both. The later entry gets `~2`, `~3`, and so on.
 */
function claim(run: Run, path: string, kind: "file" | "folder"): string {
  const parts = path.split("/");
  for (let depth = 1; depth < parts.length; depth += 1) {
    const ancestor = parts.slice(0, depth).join("/").toLowerCase();
    if (run.claimedFiles.has(ancestor)) {
      throw new ArchiveError("corrupt", `The entry "${path}" sits inside a file of the same name.`);
    }
    run.claimedFolders.add(ancestor);
  }
  const leaf = parts.pop() ?? "";
  const extension = kind === "file" ? extname(leaf) : "";
  const stem = leaf.slice(0, leaf.length - extension.length);
  const folder = parts.length > 0 ? `${parts.join("/")}/` : "";
  for (let attempt = 1; ; attempt += 1) {
    const candidate = `${folder}${stem}${attempt === 1 ? "" : `~${attempt}`}${extension}`;
    const key = candidate.toLowerCase();
    if (!run.claimedFiles.has(key) && !run.claimedFolders.has(key)) {
      (kind === "file" ? run.claimedFiles : run.claimedFolders).add(key);
      return candidate;
    }
  }
}

async function extractFiles(
  files: readonly PlannedFile[],
  prefix: string,
  depth: number,
  root: string,
  run: Run,
): Promise<void> {
  for (const file of files) {
    const path = `${prefix}${file.path}`;
    if (depth < MAX_NESTING && isArchiveName(file.path)) {
      if (await extractNested(file, path, depth, root, run)) continue;
    }
    const claimed = claim(run, path, "file");
    await writeEntry(file.entry, insideRoot(root, claimed), run);
  }
}

/** Extracts an archive found inside another. Returns false when it was left to be kept as a file. */
async function extractNested(
  file: PlannedFile,
  path: string,
  depth: number,
  root: string,
  run: Run,
): Promise<boolean> {
  const snapshot = {
    used: { ...run.used },
    warnings: run.warnings.length,
    files: new Set(run.claimedFiles),
    folders: new Set(run.claimedFolders),
  };
  const folder = claim(run, path.slice(0, path.length - extname(path).length), "folder");
  run.stagedCount += 1;
  const staged = join(run.scratch, `nested-${run.stagedCount}${extname(path).toLowerCase()}`);
  try {
    // The inner archive counts while it is staged, then only its contents do.
    await writeEntry(file.entry, staged, run);
    run.used.files = snapshot.used.files;
    run.used.bytes = snapshot.used.bytes;
    const opened = await openArchive(staged, formatOf(staged), run);
    try {
      checkEntries(opened.entries, remaining(run));
      const entries = await opened.materialize();
      if (entries !== opened.entries) checkEntries(entries, remaining(run));
      await extractFiles(planFiles(entries, path), `${folder}/`, depth + 1, root, run);
    } finally {
      opened.close();
    }
    return true;
  } catch (error) {
    if (!(error instanceof ArchiveError) || !KEPT_AS_FILE.has(error.reason)) throw error;
    await rm(insideRoot(root, folder), { recursive: true, force: true });
    run.used.files = snapshot.used.files;
    run.used.bytes = snapshot.used.bytes;
    run.warnings.length = snapshot.warnings;
    run.claimedFiles.clear();
    for (const key of snapshot.files) run.claimedFiles.add(key);
    run.claimedFolders.clear();
    for (const key of snapshot.folders) run.claimedFolders.add(key);
    run.warnings.push(`The nested archive "${path}" was kept as a file. ${error.message}`);
    return false;
  } finally {
    await rm(staged, { force: true });
  }
}

/** The one place output paths are built. It refuses anything that resolves outside the root. */
function insideRoot(root: string, path: string): string {
  const target = resolve(root, path);
  if (!target.startsWith(root + sep)) {
    throw new ArchiveError("unsafe_path", `The path "${path}" resolves outside the destination.`);
  }
  return target;
}

/** Writes one entry, counting the bytes that actually arrive rather than trusting the header. */
async function writeEntry(entry: SourceEntry, target: string, run: Run): Promise<void> {
  const { limits } = run.options;
  run.used.files += 1;
  if (run.used.files > limits.maxFiles) {
    throw new ArchiveError("too_many_files", "The archive holds more files than the limit allows.");
  }
  await mkdir(dirname(target), { recursive: true });
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      run.used.bytes += chunk.length;
      if (run.used.bytes > limits.maxBytes) {
        done(
          new ArchiveError("too_large", "The archive expands to more bytes than the limit allows."),
        );
      } else {
        done(null, chunk);
      }
    },
  });
  // The "wx" flag fails on an existing file and never follows a link at the target.
  const output = createWriteStream(target, { flags: "wx", mode: 0o644 });
  try {
    await pipeline(await entry.open(), counter, output);
  } catch (cause) {
    throw asArchiveError(cause, entry.path);
  }
}

function asArchiveError(cause: unknown, path: string): unknown {
  if (cause instanceof ArchiveError) return cause;
  const code = (cause as NodeJS.ErrnoException).code;
  // A name that is already taken, or sits under a file, is a bad archive and not a disk fault.
  if (code === "EEXIST" || code === "ENOTDIR" || code === "EISDIR") {
    return new ArchiveError("corrupt", `The entry "${path}" collides with another entry.`, {
      cause,
    });
  }
  // Other disk errors are the machine's problem. Anything else came from reading the archive.
  if (typeof code === "string" && /^E[A-Z]+$/.test(code)) return cause;
  return new ArchiveError("corrupt", `The entry "${path}" could not be read.`, { cause });
}

/** Lists a folder with `lstat` semantics, so a link is reported rather than followed. */
async function walkFolder(root: string, relative = ""): Promise<SourceEntry[]> {
  const entries: SourceEntry[] = [];
  const children = await readdir(join(root, relative), { withFileTypes: true });
  children.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const child of children) {
    const path = relative === "" ? child.name : `${relative}/${child.name}`;
    const full = join(root, path);
    if (child.isDirectory()) {
      entries.push(...(await walkFolder(root, path)));
    } else if (child.isFile()) {
      const { size } = await lstat(full);
      entries.push({
        path,
        size,
        kind: "file",
        encrypted: false,
        open: async () => createReadStream(full),
      });
    } else {
      // Symbolic links and special files such as sockets are never copied.
      entries.push({
        path,
        size: 0,
        kind: "link",
        encrypted: false,
        open: () => Promise.reject(new Error("Links are not readable.")),
      });
    }
  }
  return entries;
}
