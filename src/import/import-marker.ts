import { lstat, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";
import { isAccessError, isNotFound } from "../library-files.ts";
import { foldersAbove } from "../paths.ts";
import type { PathAndSize } from "../query/archives.ts";

/**
 * The marker of an unfinished import is a file in the pack's folder that lists every file the
 * import put there (spec §5.3). It is the only proof that the folder and what it holds came from
 * Satchel, so it decides whether a later run may delete the folder.
 */
const markerSchema = z.array(
  z.strictObject({ path: z.string().min(1), size: z.number().int().nonnegative() }),
);

/** Room for hundreds of thousands of files. Reading any file whole could exhaust the memory. */
const MAX_MARKER_BYTES = 64 * 1024 * 1024;

export function markerName(archiveId: string): string {
  return `.satchel-import-${archiveId}`;
}

/** Lists `files` in a marker. It must reach the disk before the folder gets its final name. */
export async function writeMarker(
  folder: string,
  archiveId: string,
  files: readonly PathAndSize[],
): Promise<void> {
  const list = files.map(({ path, size }) => ({ path, size }));
  await writeFile(join(folder, markerName(archiveId)), JSON.stringify(list), { flush: true });
}

/**
 * True when the folder holds nothing beyond the files its marker lists, each with its listed
 * size. Listed files may be absent. Links, empty folders and special files are never listed, so
 * any of them means that someone else used the folder. What cannot be read proves nothing either.
 */
export async function holdsOnlyMarkedFiles(folder: string, archiveId: string): Promise<boolean> {
  if (!(await isOfType(folder, "isDirectory"))) return false;
  const listed = await readMarker(folder, archiveId);
  if (listed === null) return false;
  const sizes = new Map(listed.map((file) => [file.path, file.size]));
  const parents = new Set(listed.flatMap((file) => foldersAbove(file.path)));

  const isListed = async (relative: string): Promise<boolean> => {
    for (const entry of await readdir(join(folder, relative), { withFileTypes: true })) {
      const path = relative === "" ? entry.name : `${relative}/${entry.name}`;
      if (path === markerName(archiveId)) continue;
      if (entry.isDirectory()) {
        if (!parents.has(path) || !(await isListed(path))) return false;
      } else if (!entry.isFile() || sizes.get(path) !== (await lstat(join(folder, path))).size) {
        return false;
      }
    }
    return true;
  };
  try {
    return await isListed("");
  } catch (error) {
    if (isAccessError(error)) return false;
    throw error;
  }
}

/** Removes the marker and nothing else. False when it is still there, which does no harm. */
export async function removeMarker(folder: string, archiveId: string): Promise<boolean> {
  const marker = join(folder, markerName(archiveId));
  try {
    // A link or a folder with this name was not made by an import, so it is not ours to remove.
    if (await isOfType(marker, "isFile")) await rm(marker, { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * The listed files, or null without a usable marker. One that is damaged, too large or cannot be
 * read proves nothing. It never stops an import, which then leaves the folder alone.
 */
async function readMarker(
  folder: string,
  archiveId: string,
): Promise<readonly PathAndSize[] | null> {
  const marker = join(folder, markerName(archiveId));
  try {
    const stats = await lstat(marker);
    if (!stats.isFile() || stats.size > MAX_MARKER_BYTES) return null;
    const content: unknown = JSON.parse(await readFile(marker, "utf8"));
    return markerSchema.safeParse(content).data ?? null;
  } catch {
    return null;
  }
}

/** Looks at the path itself and never through a link. */
async function isOfType(path: string, type: "isFile" | "isDirectory"): Promise<boolean> {
  try {
    return (await lstat(path))[type]();
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}
