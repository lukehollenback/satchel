import { readdir } from "node:fs/promises";
import { join } from "node:path";

import { isAccessError, pathExists } from "../library-files.ts";
import { foldCase } from "../paths.ts";
import {
  type Discovery,
  type FileTree,
  findPacks,
  type RecordedPaths,
  type TreeEntry,
} from "../rules/find-packs.ts";
import { compareText } from "../rules/path-parts.ts";

/** Finds every pack in `downloads/`, and the files that are not part of one (spec §5.1). */
export async function discoverCandidates(
  downloadsDir: string,
  recorded: RecordedPaths,
): Promise<Discovery> {
  const disk: FileTree = {
    list: (at) => (at === downloadsDir ? listDownloads(at) : listFolder(at)),
    isUnlisted: isOnlyOnDisk,
    isUnreadable: isAccessError,
  };
  const { candidates, looseFiles, waitingSidecars, unreadable } = await findPacks(
    disk,
    downloadsDir,
    recorded,
  );
  return {
    candidates: candidates.toSorted((a, b) => compareText(a.path, b.path)),
    looseFiles: looseFiles.toSorted(compareText),
    waitingSidecars: waitingSidecars.toSorted(compareText),
    unreadable: unreadable.toSorted(compareText),
  };
}

async function listDownloads(downloadsDir: string): Promise<readonly TreeEntry[]> {
  try {
    return await listFolder(downloadsDir);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
    throw new Error(
      `The folder "${downloadsDir}" does not exist. Create it, or check that LIBRARY_ROOT is available.`,
      { cause },
    );
  }
}

async function listFolder(folder: string): Promise<readonly TreeEntry[]> {
  const entries = await readdir(folder, { withFileTypes: true });
  return entries.map((entry) => ({
    name: entry.name,
    at: join(folder, entry.name),
    kind: entry.isDirectory() ? "folder" : entry.isFile() ? "file" : "other",
  }));
}

async function isOnlyOnDisk(
  folder: string,
  name: string,
  listed: ReadonlySet<string>,
): Promise<boolean> {
  try {
    if (!(await pathExists(join(folder, name)))) return false;
  } catch (error) {
    // The folder has so long a name that no sidecar can have it.
    if ((error as NodeJS.ErrnoException).code === "ENAMETOOLONG") return false;
    throw error;
  }
  // Many disks also find a name by another spelling. If that was listed, it is another file's.
  const key = foldCase(name);
  return ![...listed].some((other) => foldCase(other) === key);
}
