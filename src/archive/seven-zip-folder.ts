import { lstat, mkdtemp, readdir, readlink, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";

const PREFIX = "satchel-7z-";
/** The prefix, and the six characters that `mkdtemp` adds. */
const FOLDER_NAME = /^satchel-7z-[A-Za-z0-9]{6}$/;
const LINK_NAMES = ["input.7z", "input.rar"] as const;
/** Far longer than it takes to put a link into a new folder, and than 7-Zip takes for an archive. */
const EMPTY_FOLDER_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** The name of the only thing in the folder: a link to the archive. */
export type LinkName = (typeof LINK_NAMES)[number];

/**
 * Creates the folder that 7-Zip runs in. It is in the system's temp folder, because the disk of a
 * library may not support links.
 */
export function createSevenZipFolder(): Promise<string> {
  return mkdtemp(join(tmpdir(), PREFIX));
}

/**
 * Removes the folders that killed imports of this library left behind (spec §5.3, AC-I29).
 * `archiveFolders` are the folders of this library that hold archives while they are read.
 *
 * Call it with the library lock held and before any job runs, so that no import of a process with
 * the same DATA_DIR is using them. The lock is in DATA_DIR, so it does not exclude a process that
 * uses this library with another one. An import there can then fail when it starts 7-Zip, and can be
 * retried. Its archive and the library are not touched.
 *
 * The system's temp folder is shared with every other program, so a folder goes only when all that
 * is in it is the link that Satchel makes. No more than that link and an empty folder is ever
 * deleted, so whatever is added in the meantime stays too.
 */
export async function removeSevenZipLeftovers(
  archiveFolders: readonly string[],
  now = Date.now(),
): Promise<void> {
  const names = await unlessRefused(() => readdir(tmpdir()));
  for (const name of names ?? []) {
    if (!FOLDER_NAME.test(name)) continue;
    await unlessRefused(() => removeLeftover(join(tmpdir(), name), archiveFolders, now));
  }
}

async function removeLeftover(
  folder: string,
  archiveFolders: readonly string[],
  now: number,
): Promise<void> {
  const stats = await lstat(folder);
  // Windows has no user ids, but its temp folder belongs to one user.
  if (!stats.isDirectory() || (process.getuid && stats.uid !== process.getuid())) return;
  const [name, ...others] = await readdir(folder);
  if (name === undefined) {
    // On Windows there is never a link, so nothing tells which library an empty folder was for. One
    // that is old cannot belong to an import that runs now.
    if (now - stats.mtimeMs > EMPTY_FOLDER_MAX_AGE_MS) await rmdir(folder);
    return;
  }
  if (others.length > 0 || !(LINK_NAMES as readonly string[]).includes(name)) return;
  const link = join(folder, name);
  if (!(await lstat(link)).isSymbolicLink()) return;
  // Another library may be importing right now, also one that is inside the folder of this one.
  const target = await readlink(link);
  if (!archiveFolders.some((parent) => target.startsWith(parent + sep))) return;
  await unlink(link);
  await rmdir(folder);
}

/** Leaves alone what the system refuses to show or remove. A leftover is never worth a failed start. */
async function unlessRefused<T>(work: () => Promise<T>): Promise<T | undefined> {
  try {
    return await work();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === undefined) throw error;
    return undefined;
  }
}
