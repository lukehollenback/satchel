import { open } from "node:fs/promises";

import { mapConcurrent } from "./map-concurrent.ts";

const FLUSHES_AT_ONCE = 8;

/**
 * Writes the contents of files through to the disk, a few at a time (spec §5.3). Call it once, after
 * all of them are written: the first flush can then take the others with it, which made 10,000 small
 * files cost less than a second where a flush after each one would cost nearly a minute.
 */
export async function flushFiles(paths: readonly string[]): Promise<void> {
  await mapConcurrent(paths, FLUSHES_AT_ONCE, async (path) => {
    // Nothing is written, but Windows only flushes what was opened for writing.
    const file = await open(path, "r+");
    try {
      await file.sync();
    } finally {
      await file.close();
    }
  });
}

/** Writes the names in folders through to the disk, where the system can do that. */
export async function flushFolders(
  paths: readonly string[],
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  await mapConcurrent(paths, FLUSHES_AT_ONCE, async (path) => {
    const folder = await open(path, "r");
    try {
      await folder.sync();
    } catch (error) {
      if (!cannotFlushFolders(error, platform)) throw error;
    } finally {
      await folder.close();
    }
  });
}

/**
 * True when the error says that folders cannot be flushed here at all, and not that this flush
 * failed. Windows refuses every folder, because Node opens it without the right to write. A file
 * system without support says so itself, as some network and container mounts do.
 */
function cannotFlushFolders(error: unknown, platform: NodeJS.Platform): boolean {
  const { code } = error as NodeJS.ErrnoException;
  return code === "EINVAL" || code === "ENOTSUP" || (code === "EPERM" && platform === "win32");
}
