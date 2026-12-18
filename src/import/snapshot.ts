import { stat } from "node:fs/promises";
import { join } from "node:path";

import { isArchiveLeftover } from "../paths.ts";
import type { ArchiveKind, ArchiveRow, ArchiveStats } from "../query/archives.ts";
import { findOnDisk, walkFiles } from "./library-files.ts";
import { mapConcurrent } from "./map-concurrent.ts";

const STATS_AT_ONCE = 16;
const UNREADABLE_CODES: ReadonlySet<string> = new Set(["ENOENT", "EACCES", "EPERM", "EBUSY"]);

/** A file that vanished or is locked, as happens while something else is still writing it. */
export function isUnreadable(error: unknown): boolean {
  return UNREADABLE_CODES.has((error as NodeJS.ErrnoException).code ?? "");
}

/**
 * Looks at an archive or folder in `downloads/` without reading it. Null when it cannot be read.
 * For a folder it adds up the files, leaving out what a file manager may drop in at any time.
 */
export async function takeSnapshot(
  downloadsDir: string,
  path: string,
  kind: ArchiveKind,
): Promise<ArchiveStats | null> {
  try {
    const full = await findOnDisk(downloadsDir, path);
    if (full === null) return null;
    return kind === "archive" ? await snapshotFile(full) : await snapshotFolder(full);
  } catch (error) {
    if (isUnreadable(error)) return null;
    throw error;
  }
}

async function snapshotFile(path: string): Promise<ArchiveStats> {
  const { size, mtimeMs } = await stat(path);
  return { size, fileCount: 1, mtimeMs: Math.trunc(mtimeMs) };
}

async function snapshotFolder(folder: string): Promise<ArchiveStats> {
  const paths: string[] = [];
  for await (const path of walkFiles(folder)) {
    if (!isArchiveLeftover(path)) paths.push(path);
  }
  const files = await mapConcurrent(paths, STATS_AT_ONCE, (path) =>
    snapshotFile(join(folder, path)),
  );
  return {
    size: files.reduce((total, file) => total + file.size, 0),
    fileCount: files.length,
    mtimeMs: files.reduce((newest, file) => Math.max(newest, file.mtimeMs), 0),
  };
}

export function isSameSnapshot(a: ArchiveStats | null, b: ArchiveStats | null): boolean {
  return (
    a !== null &&
    b !== null &&
    a.size === b.size &&
    a.fileCount === b.fileCount &&
    a.mtimeMs === b.mtimeMs
  );
}

/** True when what is on disk is still what the row recorded. */
export function matchesRow(row: ArchiveRow, snapshot: ArchiveStats | null): boolean {
  if (row.mtime_ms === null) return false;
  const recorded = { size: row.size, fileCount: row.file_count, mtimeMs: row.mtime_ms };
  return isSameSnapshot(recorded, snapshot);
}
