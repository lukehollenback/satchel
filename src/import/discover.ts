import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { extname, join } from "node:path";
import { isAccessError } from "../library-files.ts";
import { ARCHIVE_EXTENSIONS, normalizeRelPath, SIDECAR_SUFFIX } from "../paths.ts";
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
  /** Folders that could not be read. A folder they leave undecided is not a candidate. */
  readonly unreadable: readonly string[];
}

const PARTIAL_EXTENSIONS: ReadonlySet<string> = new Set([".part", ".crdownload", ".tmp"]);
const SYSTEM_NAMES: ReadonlySet<string> = new Set(["__macosx", "thumbs.db", "desktop.ini"]);

/** Finds every pack in `downloads/` and the top-level files that are not one (spec §5.1). */
export async function discoverCandidates(downloadsDir: string): Promise<Discovery> {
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
  const candidates: Candidate[] = [];
  const looseFiles: string[] = [];
  const unreadable: string[] = [];
  const claimedSidecars = new Set<string>();
  const names = new Set(entries.map((entry) => entry.name));
  for (const entry of entries) {
    const path = normalizeRelPath(entry.name);
    const sidecarPath = sidecarOf(entry.name, "", names);
    const isPack = isArchive(entry) || (entry.isDirectory() && sidecarPath !== null);
    if (isPack) {
      if (sidecarPath !== null) claimedSidecars.add(sidecarPath);
      candidates.push({ path, kind: entry.isDirectory() ? "folder" : "archive", sidecarPath });
    } else if (entry.isDirectory()) {
      const inside = await lookInside(join(downloadsDir, entry.name), path);
      if (inside.is === "pack") candidates.push({ path, kind: "folder", sidecarPath });
      else if (inside.is === "unreadable") unreadable.push(...inside.paths);
      else candidates.push(...inside.candidates);
    } else {
      looseFiles.push(path);
    }
  }
  return {
    candidates: candidates.sort((a, b) => compareText(a.path, b.path)),
    // A sidecar that found its pack is not loose. One without a pack is worth showing.
    looseFiles: looseFiles.filter((path) => !claimedSidecars.has(path)).sort(compareText),
    unreadable: unreadable.sort(compareText),
  };
}

/** What a folder turned out to be (spec §5.1). */
type Inside =
  | { readonly is: "pack" }
  | { readonly is: "organizer"; readonly candidates: readonly Candidate[] }
  | { readonly is: "unreadable"; readonly paths: readonly string[] };

/**
 * Decides whether a folder is one pack or only organizes others. A subfolder with a sidecar is
 * always a pack of its own. When a subfolder cannot be read the answer is unknown, unless loose
 * files elsewhere settle it, and guessing could split one pack into several.
 */
async function lookInside(folder: string, storedPath: string): Promise<Inside> {
  let entries: Dirent[];
  try {
    entries = await listEntries(folder);
  } catch (error) {
    if (isAccessError(error)) return { is: "unreadable", paths: [storedPath] };
    throw error;
  }
  const names = new Set(entries.map((entry) => entry.name));
  const isLoose = (entry: Dirent): boolean =>
    !entry.isDirectory() && !isArchive(entry) && !isSidecar(entry);
  // Checked before going deeper, so a large folder pack is settled by its first loose file.
  if (entries.some(isLoose)) return { is: "pack" };

  const candidates: Candidate[] = [];
  const unreadable: string[] = [];
  for (const entry of entries) {
    if (isSidecar(entry)) continue;
    const path = `${storedPath}/${normalizeRelPath(entry.name)}`;
    const sidecarPath = sidecarOf(entry.name, `${storedPath}/`, names);
    if (isArchive(entry)) {
      candidates.push({ path, kind: "archive", sidecarPath });
    } else if (sidecarPath !== null) {
      candidates.push({ path, kind: "folder", sidecarPath });
    } else {
      const inside = await lookInside(join(folder, entry.name), path);
      if (inside.is === "pack") return inside;
      if (inside.is === "unreadable") unreadable.push(...inside.paths);
      else candidates.push(...inside.candidates);
    }
  }
  return unreadable.length > 0
    ? { is: "unreadable", paths: unreadable }
    : { is: "organizer", candidates };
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

function sidecarOf(name: string, folder: string, names: ReadonlySet<string>): string | null {
  const sidecar = `${name}${SIDECAR_SUFFIX}`;
  return names.has(sidecar) ? `${folder}${normalizeRelPath(sidecar)}` : null;
}
