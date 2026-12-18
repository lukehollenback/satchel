import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, lstat, open } from "node:fs/promises";
import { join, relative, sep } from "node:path";

import { findOnDisk, isNotFound, readAtMost } from "../library-files.ts";

/**
 * The file on the disk is gone or not the one that was imported. A person may put it back, so this
 * says nothing about the asset and is never recorded (AC-Q12).
 */
export class FileChangedError extends Error {
  constructor(path: string, problem: string, options?: ErrorOptions) {
    super(`The file "${path}" ${problem}`, options);
    this.name = "FileChangedError";
  }
}

export interface ImportedFile {
  /** Relative to the library. */
  readonly path: string;
  readonly sha256: string;
  readonly size: number;
}

/**
 * Reads a file of the library that has exactly the content that was imported. A preview is shared
 * by all files with the same hash, so other content must never be drawn under it.
 */
export async function readImportedFile(libraryRoot: string, file: ImportedFile): Promise<Buffer> {
  const { path } = file;
  return withFileAt(libraryRoot, path, async (full) => {
    const { size } = await lstat(full);
    if (size === file.size) {
      const bytes = await readAtMost(full, size);
      if (createHash("sha256").update(bytes).digest("hex") === file.sha256) return bytes;
    }
    throw new FileChangedError(path, "was changed after it was imported.");
  });
}

export interface OpenFile {
  readonly handle: FileHandle;
  readonly size: number;
  readonly mtimeMs: number;
}

/**
 * Opens a file of the library as it is now, also when a person changed it since the import. The
 * caller closes it. `path` is relative to the library.
 */
export async function openLibraryFile(libraryRoot: string, path: string): Promise<OpenFile> {
  return withFileAt(libraryRoot, path, async (full) => {
    // A link put there after the check is refused by the system. Windows has no such flag.
    const handle = await open(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const { size, mtimeMs } = await handle.stat();
      return { handle, size, mtimeMs };
    } catch (error) {
      await handle.close();
      throw error;
    }
  });
}

/** Finds a file that is really inside the library, and says for a person when it is not. */
async function withFileAt<T>(
  libraryRoot: string,
  path: string,
  work: (full: string) => Promise<T>,
): Promise<T> {
  try {
    const full = await findOnDisk(libraryRoot, path);
    if (full === null) throw new FileChangedError(path, "is missing.");
    await assertNoLink(libraryRoot, full, path);
    return await work(full);
  } catch (cause) {
    if (isNotFound(cause)) throw new FileChangedError(path, "is missing.", { cause });
    // The system's answer to opening a link that was put there after the check.
    if ((cause as NodeJS.ErrnoException).code === "ELOOP") {
      throw new FileChangedError(path, "is a link, which Satchel does not follow.", { cause });
    }
    throw cause;
  }
}

/** Looks at each folder on the way too, because a link there leads out of the library as well. */
async function assertNoLink(libraryRoot: string, full: string, path: string): Promise<void> {
  const parts = relative(libraryRoot, full).split(sep);
  if (parts.includes("..")) throw new FileChangedError(path, "is not inside the library.");
  let at = libraryRoot;
  for (const [index, part] of parts.entries()) {
    at = join(at, part);
    const stats = await lstat(at);
    if (stats.isSymbolicLink()) {
      throw new FileChangedError(path, "is a link, which Satchel does not follow.");
    }
    if (index === parts.length - 1 && !stats.isFile()) {
      throw new FileChangedError(path, "is no longer a file.");
    }
  }
}
