import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { extname, join } from "node:path";

import { foldCase } from "../archive/pack-names.ts";
import { isAccessError, pathExists } from "../library-files.ts";
import { ARCHIVE_EXTENSIONS, foldersAbove, normalizeRelPath, SIDECAR_SUFFIX } from "../paths.ts";
import type { ArchiveKind } from "../query/archives.ts";
import { compareText } from "../rules/path-parts.ts";

/** Something in `downloads/` that is one pack. Paths are stored paths, relative to it. */
export interface Candidate {
  readonly path: string;
  readonly kind: ArchiveKind;
  readonly sidecarPath: string | null;
}

export interface Discovery {
  readonly candidates: readonly Candidate[];
  readonly looseFiles: readonly string[];
  /** Sidecars with nothing beside them that they could belong to. */
  readonly waitingSidecars: readonly string[];
  /** Folders that could not be read. A folder they leave undecided is not a candidate. */
  readonly unreadable: readonly string[];
}

const PARTIAL_EXTENSIONS: ReadonlySet<string> = new Set([".part", ".crdownload", ".tmp"]);
const SYSTEM_NAMES: ReadonlySet<string> = new Set(["__macosx", "thumbs.db", "desktop.ini"]);

/**
 * The paths of the archives and folder packs that are recorded, whatever became of them. They keep
 * a folder what it was when something of it was first recorded (spec §5.1).
 */
export interface RecordedPaths {
  readonly archives: readonly string[];
  readonly folders: readonly string[];
}

/**
 * Finds every pack in `downloads/`, and the files that are not part of one (spec §5.1). It only
 * lists folders, so it costs little however large the files are.
 */
export async function discoverCandidates(
  downloadsDir: string,
  recorded: RecordedPaths,
): Promise<Discovery> {
  let entries: Dirent[];
  try {
    entries = await listEntries(downloadsDir);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
    throw new Error(
      `The folder "${downloadsDir}" does not exist. Create it, or check that LIBRARY_ROOT is available.`,
      { cause },
    );
  }
  const paths = [...recorded.archives, ...recorded.folders];
  const { candidates, looseFiles, waitingSidecars, unreadable } = await listOrganizer(
    { folder: downloadsDir, storedPath: "", entries },
    {
      packs: new Set(paths),
      folderPacks: new Set(recorded.folders),
      organizers: new Set(paths.flatMap(foldersAbove)),
    },
  );
  return {
    candidates: candidates.toSorted((a, b) => compareText(a.path, b.path)),
    looseFiles: looseFiles.toSorted(compareText),
    waitingSidecars: waitingSidecars.toSorted(compareText),
    unreadable: unreadable.toSorted(compareText),
  };
}

interface Recorded {
  readonly packs: ReadonlySet<string>;
  readonly folderPacks: ReadonlySet<string>;
  /** The folders above a recorded path. They only count while something recorded is in them. */
  readonly organizers: ReadonlySet<string>;
}

interface ListedFolder {
  readonly folder: string;
  /** Its stored path, or empty for `downloads/` itself. */
  readonly storedPath: string;
  readonly entries: readonly Dirent[];
}

/** Lists a folder that is known to only organize, as `downloads/` itself does. */
async function listOrganizer(
  { folder, storedPath, entries }: ListedFolder,
  recorded: Recorded,
): Promise<Discovery> {
  const candidates: Candidate[] = [];
  const looseFiles: string[] = [];
  const waitingSidecars: string[] = [];
  const unreadable: string[] = [];
  const claimedSidecars = new Set<string>();
  const names = new Set(entries.map((entry) => entry.name));
  const prefix = storedPath === "" ? "" : `${storedPath}/`;
  for (const entry of entries) {
    const path = `${prefix}${normalizeRelPath(entry.name)}`;
    if (!entry.isDirectory() && !isArchive(entry)) {
      (isWaiting(entry, names) ? waitingSidecars : looseFiles).push(path);
      continue;
    }
    let sidecarPath: string | null;
    try {
      sidecarPath = await findSidecar(folder, entry, prefix, names);
    } catch (error) {
      if (!isAccessError(error)) throw error;
      unreadable.push(path);
      continue;
    }
    const inside = entry.isDirectory()
      ? await decideFolder(join(folder, entry.name), path, sidecarPath !== null, recorded)
      : ({ is: "pack" } as const);
    if (inside.is === "pack") {
      if (sidecarPath !== null) claimedSidecars.add(sidecarPath);
      candidates.push({ path, kind: entry.isDirectory() ? "folder" : "archive", sidecarPath });
    } else if (inside.is === "unreadable") {
      unreadable.push(...inside.paths);
    } else {
      candidates.push(...inside.candidates);
      looseFiles.push(...inside.looseFiles);
      waitingSidecars.push(...inside.waitingSidecars);
      unreadable.push(...inside.unreadable);
    }
  }
  return {
    candidates,
    // A sidecar that found its pack is not loose. One beside something else is worth showing.
    looseFiles: looseFiles.filter((path) => !claimedSidecars.has(path)),
    waitingSidecars,
    unreadable,
  };
}

/** What a folder turned out to be (spec §5.1). */
type Inside =
  | { readonly is: "pack" }
  | ({ readonly is: "organizer" } & Discovery)
  | { readonly is: "unreadable"; readonly paths: readonly string[] };

/** What is recorded about a folder comes before its sidecar, and both before what is in it. */
async function decideFolder(
  folder: string,
  storedPath: string,
  hasSidecar: boolean,
  recorded: Recorded,
): Promise<Inside> {
  if (recorded.folderPacks.has(storedPath)) {
    const inside = await lookInside(folder, storedPath);
    const isEmpty = inside.is === "organizer" && inside.candidates.length === 0;
    return isEmpty ? inside : { is: "pack" };
  }
  if (await holdsRecorded(folder, storedPath, recorded)) {
    return unlessUnreadable(storedPath, async () => {
      const entries = await listEntries(folder);
      return {
        is: "organizer",
        ...(await listOrganizer({ folder, storedPath, entries }, recorded)),
      };
    });
  }
  return hasSidecar ? { is: "pack" } : lookInside(folder, storedPath);
}

/**
 * Whether a recorded archive or folder pack is still somewhere in a folder. One that the disk
 * hides counts as still there, so that a lost permission cannot turn the folder into one pack.
 */
async function holdsRecorded(
  folder: string,
  storedPath: string,
  recorded: Recorded,
): Promise<boolean> {
  if (!recorded.organizers.has(storedPath)) return false;
  let entries: Dirent[];
  try {
    entries = await listEntries(folder);
  } catch (error) {
    if (isAccessError(error)) return true;
    throw error;
  }
  for (const entry of entries) {
    const path = `${storedPath}/${normalizeRelPath(entry.name)}`;
    if (recorded.packs.has(path) && (entry.isDirectory() || isArchive(entry))) return true;
    if (entry.isDirectory() && (await holdsRecorded(join(folder, entry.name), path, recorded))) {
      return true;
    }
  }
  return false;
}

/**
 * Decides whether a folder of which nothing is recorded is one pack or only organizes others. A
 * subfolder with a sidecar is always a pack of its own. When a subfolder cannot be read the answer
 * is unknown, unless loose files elsewhere settle it, and guessing could split one pack into
 * several.
 */
function lookInside(folder: string, storedPath: string): Promise<Inside> {
  return unlessUnreadable(storedPath, async () => {
    const entries = await listEntries(folder);
    const names = new Set(entries.map((entry) => entry.name));
    const isLoose = (entry: Dirent): boolean =>
      !entry.isDirectory() && !isArchive(entry) && !isSidecar(entry);
    // Checked before going deeper, so a large folder pack is settled by its first loose file.
    if (entries.some(isLoose)) return { is: "pack" };

    const candidates: Candidate[] = [];
    const waitingSidecars: string[] = [];
    const unreadable: string[] = [];
    for (const entry of entries) {
      const path = `${storedPath}/${normalizeRelPath(entry.name)}`;
      if (isSidecar(entry)) {
        if (isWaiting(entry, names)) waitingSidecars.push(path);
        continue;
      }
      const sidecarPath = await findSidecar(folder, entry, `${storedPath}/`, names);
      if (isArchive(entry)) {
        candidates.push({ path, kind: "archive", sidecarPath });
      } else if (sidecarPath !== null) {
        candidates.push({ path, kind: "folder", sidecarPath });
      } else {
        const inside = await lookInside(join(folder, entry.name), path);
        if (inside.is === "pack") return inside;
        if (inside.is === "unreadable") unreadable.push(...inside.paths);
        else {
          candidates.push(...inside.candidates);
          waitingSidecars.push(...inside.waitingSidecars);
        }
      }
    }
    return unreadable.length > 0
      ? { is: "unreadable", paths: unreadable }
      : { is: "organizer", candidates, looseFiles: [], waitingSidecars, unreadable };
  });
}

async function unlessUnreadable(path: string, look: () => Promise<Inside>): Promise<Inside> {
  try {
    return await look();
  } catch (error) {
    if (isAccessError(error)) return { is: "unreadable", paths: [path] };
    throw error;
  }
}

async function listEntries(folder: string): Promise<Dirent[]> {
  const entries = await readdir(folder, { withFileTypes: true });
  return entries.filter(({ name }) => !isIgnoredName(name));
}

/** Hidden entries, downloads still in progress, and files an operating system leaves behind. */
export function isIgnoredName(name: string): boolean {
  const lower = name.toLowerCase();
  return name.startsWith(".") || PARTIAL_EXTENSIONS.has(extname(lower)) || SYSTEM_NAMES.has(lower);
}

function isArchive(entry: Dirent): boolean {
  const extension = extname(entry.name).toLowerCase();
  return entry.isFile() && (ARCHIVE_EXTENSIONS as readonly string[]).includes(extension);
}

/** A link with such a name counts too. It is refused later, with a reason (spec §6). */
function isSidecar(entry: Dirent): boolean {
  return !entry.isDirectory() && entry.name.endsWith(SIDECAR_SUFFIX);
}

/** A sidecar with nothing of its archive's name beside it, so the archive may still come. */
function isWaiting(entry: Dirent, names: ReadonlySet<string>): boolean {
  return isSidecar(entry) && !names.has(entry.name.slice(0, -SIDECAR_SUFFIX.length));
}

/**
 * The stored path of the sidecar of an archive or folder, or null. A listing can have a folder and
 * not the sidecar that was put there before it, and the folder would be split into packs for good
 * (AC-U59). So the disk is asked too. An archive is one pack either way, and gets its sidecar later.
 */
async function findSidecar(
  folder: string,
  entry: Dirent,
  prefix: string,
  names: ReadonlySet<string>,
): Promise<string | null> {
  const sidecar = `${entry.name}${SIDECAR_SUFFIX}`;
  const isThere =
    names.has(sidecar) ||
    (entry.isDirectory() && (await isOnlyOnDisk(join(folder, sidecar), sidecar, names)));
  return isThere ? `${prefix}${normalizeRelPath(sidecar)}` : null;
}

async function isOnlyOnDisk(
  path: string,
  name: string,
  listed: ReadonlySet<string>,
): Promise<boolean> {
  try {
    if (!(await pathExists(path))) return false;
  } catch (error) {
    // The folder has so long a name that no sidecar can have it.
    if ((error as NodeJS.ErrnoException).code === "ENAMETOOLONG") return false;
    throw error;
  }
  // Many disks also find a name by another spelling. If that was listed, it is another file's.
  const key = foldCase(name);
  return ![...listed].some((other) => foldCase(other) === key);
}
