import { lstat, readdir, realpath, rm } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";

import { normalizeRelPath } from "../paths.ts";

export function isNotFound(error: unknown): boolean {
  const { code } = error as NodeJS.ErrnoException;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** The disk refuses to be read, as opposed to the path being absent. */
export function isAccessError(error: unknown): boolean {
  const { code } = error as NodeJS.ErrnoException;
  return code === "EACCES" || code === "EPERM" || code === "EIO";
}

/** True when anything, even a broken link, has this path. */
export async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

/** Every regular file under a folder, as paths relative to it that use `/`. */
export async function* walkFiles(root: string, relative = ""): AsyncGenerator<string> {
  for (const entry of await readdir(join(root, relative), { withFileTypes: true })) {
    const path = relative === "" ? entry.name : `${relative}/${entry.name}`;
    if (entry.isDirectory()) yield* walkFiles(root, path);
    else if (entry.isFile()) yield path;
  }
}

/**
 * Finds the real path behind a stored one, or null. Stored paths are normalized, but a disk may
 * hold a decomposed name, or on Linux one with a backslash, which a plain join would not find.
 */
export async function findOnDisk(root: string, storedPath: string): Promise<string | null> {
  const direct = join(root, storedPath);
  if (await pathExists(direct)) return direct;
  let names: string[];
  try {
    names = await readdir(root);
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
  for (const name of names) {
    const stored = normalizeRelPath(name);
    if (stored === storedPath) return join(root, name);
    if (storedPath.startsWith(`${stored}/`)) {
      const found = await findOnDisk(join(root, name), storedPath.slice(stored.length + 1));
      if (found !== null) return found;
    }
  }
  return null;
}

/**
 * The only recursive delete in the library. It refuses a folder that is not strictly inside
 * `parent` once links in the path are resolved, so a wrong path cannot reach other files.
 */
export async function removeFolderInside(parent: string, folder: string): Promise<void> {
  if (!(await pathExists(folder))) return;
  const realParent = await realpath(parent);
  // The folder itself is not resolved: if it is a link, only the link goes.
  const target = join(await realpath(dirname(folder)), basename(folder));
  if (!target.startsWith(realParent + sep)) {
    throw new Error(`Refused to delete "${target}", because it is not inside "${realParent}".`);
  }
  await rm(target, { recursive: true, force: true });
}
