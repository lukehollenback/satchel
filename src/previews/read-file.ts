import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { join, relative, sep } from "node:path";

import { findOnDisk, isNotFound, readAtMost } from "../library-files.ts";

/**
 * The file on the disk is not the one that was imported. A person may put it back, so this says
 * nothing about the asset and is never recorded (AC-Q12).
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
  try {
    const full = await findOnDisk(libraryRoot, path);
    if (full === null) throw new FileChangedError(path, "is missing.");
    await assertNoLink(libraryRoot, full, path);
    const { size } = await lstat(full);
    if (size === file.size) {
      const bytes = await readAtMost(full, size);
      if (createHash("sha256").update(bytes).digest("hex") === file.sha256) return bytes;
    }
  } catch (cause) {
    if (isNotFound(cause)) throw new FileChangedError(path, "is missing.", { cause });
    // The system's answer to opening a link that was put there after the check.
    if ((cause as NodeJS.ErrnoException).code === "ELOOP") {
      throw new FileChangedError(path, "is a link, which Satchel does not follow.", { cause });
    }
    throw cause;
  }
  throw new FileChangedError(path, "was changed after it was imported.");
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
