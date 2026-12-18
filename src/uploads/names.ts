import { extname } from "node:path";

import { isUnsafePath, pathSizeProblem } from "../archive/check-entries.ts";
import { foldCase } from "../archive/pack-names.ts";
import { shorten } from "../archive/source.ts";
import { isIgnoredName } from "../import/discover.ts";
import {
  ARCHIVE_EXTENSIONS,
  foldersAbove,
  normalizeRelPath,
  SIDECAR_SUFFIX,
  toSafeRelPath,
} from "../paths.ts";
import type { RefusedName } from "./errors.ts";

export interface AnnouncedFile {
  readonly path: string;
  readonly size: number;
}

export interface PlannedFile extends AnnouncedFile {
  /** Its path in `downloads/`, which any common disk can hold. */
  readonly storedAs: string;
}

export interface NamePlan {
  readonly files: readonly PlannedFile[];
  readonly refused: readonly RefusedName[];
}

/** Gives every announced file its path in `downloads/`, or the reason why it gets none (AC-U21). */
export function planNames(announced: readonly AnnouncedFile[]): NamePlan {
  const files: PlannedFile[] = [];
  const refused: RefusedName[] = [];
  const names = new UploadNames();
  for (const { path, size } of announced) {
    const unsafe = checkPath(path);
    if (unsafe !== null) {
      refused.push(unsafe);
      continue;
    }
    const storedAs = toStoredPath(path);
    const problem = checkTopName(path, storedAs) ?? names.add(path, storedAs);
    if (problem === null) files.push({ path, size, storedAs });
    else refused.push(problem);
  }
  return { files, refused };
}

/** The name in `downloads/` that a file is in, or that it has itself. */
export function topNameOf(path: string): string {
  return normalizeRelPath(path).split("/", 1)[0] ?? "";
}

/** The archive or folder that a name belongs to, which is the name itself unless it is a sidecar. */
export function packOf(name: string): string {
  return name.endsWith(SIDECAR_SUFFIX) ? name.slice(0, -SIDECAR_SUFFIX.length) : name;
}

export function nameExists(path: string): RefusedName {
  const message = `"${shorten(path)}" is in downloads already.`;
  return { path, problem: "exists", message };
}

function checkPath(path: string): RefusedName | null {
  const parts = normalizeRelPath(path).split("/");
  const isUsable =
    path.isWellFormed() && !isUnsafePath(path) && !parts.some((part) => /^\.?$/.test(part));
  const reason = pathSizeProblem(path) ?? (isUsable ? null : "is not a path inside a folder.");
  if (reason === null) return null;
  return { path, problem: "unsafe", message: `The path "${shorten(path)}" ${reason}` };
}

/** What a scan would pass over for ever must not be taken as if it would be imported. */
function checkTopName(path: string, storedAs: string): RefusedName | null {
  const name = topNameOf(storedAs);
  if (isIgnoredName(name)) {
    const message = `"${shorten(name)}" has a name that Satchel passes over in downloads.`;
    return { path, problem: "hidden", message };
  }
  const extension = extname(name).toLowerCase();
  const isImported =
    storedAs.includes("/") ||
    (ARCHIVE_EXTENSIONS as readonly string[]).includes(extension) ||
    name.endsWith(SIDECAR_SUFFIX);
  if (isImported) return null;
  const message = `"${shorten(name)}" is no archive, folder or sidecar, so it would not be imported.`;
  return { path, problem: "loose", message };
}

/** A sidecar is named after its archive, so it has to follow when that gets another name. */
function toStoredPath(path: string): string {
  const pack = packOf(path);
  const isSidecar = pack !== path && !/(^|[\\/])$/.test(pack);
  return isSidecar ? `${toSafeRelPath(pack)}${SIDECAR_SUFFIX}` : toSafeRelPath(path);
}

interface UsedName {
  readonly spelling: string;
  readonly isFile: boolean;
  /** The announced file that needs it. */
  readonly path: string;
}

/** Finds files that a disk that ignores case or Unicode forms would put in one place. */
class UploadNames {
  readonly #used = new Map<string, UsedName>();

  /** Takes the names of a file and its folders, or says which other file is in the way. */
  add(path: string, storedAs: string): RefusedName | null {
    const folders = foldersAbove(storedAs);
    const inTheWay = folders
      .map((folder) => ({ folder, used: this.#used.get(foldCase(folder)) }))
      .find(({ folder, used }) => used && (used.isFile || used.spelling !== folder))?.used;
    const twin = inTheWay ?? this.#used.get(foldCase(storedAs));
    if (twin) {
      const message = `"${shorten(path)}" and "${shorten(twin.path)}" would get the same name on some disks.`;
      return { path, problem: "duplicate", message };
    }
    for (const spelling of folders) {
      this.#used.set(foldCase(spelling), { spelling, isFile: false, path });
    }
    this.#used.set(foldCase(storedAs), { spelling: storedAs, isFile: true, path });
    return null;
  }
}
