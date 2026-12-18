import { isArchiveLeftover, normalizeRelPath } from "../paths.ts";
import type { Budget } from "./budget.ts";
import { ArchiveError, type SourceEntry, shorten, type VisitEntry } from "./source.ts";

const MAX_PATH_CHARACTERS = 1024;
/** Common file systems allow 255 bytes. The rest is room for a `~2` suffix. */
const MAX_SEGMENT_BYTES = 250;
const MAX_FOLDERS = 32;

/**
 * Checks each entry as a reader lists it, and adds the files worth keeping to `files`. The first
 * problem stops the listing, so a hostile archive is refused before all of it is in memory.
 */
export function createEntryCheck(budget: Budget, files: SourceEntry[]): VisitEntry {
  let bytes = 0;
  return (entry) => {
    budget.listEntry();
    if (entry.kind === "link") {
      throw new ArchiveError(
        "link_entry",
        `The entry "${shorten(entry.path)}" is a link, which is refused.`,
      );
    }
    checkPathSize(entry.path);
    if (isUnsafePath(entry.path)) {
      throw new ArchiveError(
        "unsafe_path",
        `The entry "${shorten(entry.path)}" has an unsafe path.`,
      );
    }
    if (entry.kind === "directory") return;
    if (entry.encrypted) {
      throw new ArchiveError(
        "encrypted",
        `The entry "${shorten(entry.path)}" is password protected.`,
      );
    }
    if (isArchiveLeftover(entry.path)) return;
    bytes += entry.size;
    budget.checkListed(files.length + 1, bytes);
    files.push(entry);
  };
}

/** Refuses names that no disk can hold, or that cost far more to create than to send. */
export function checkPathSize(path: string): void {
  const problem = pathSizeProblem(path);
  if (problem === null) return;
  throw new ArchiveError("unsafe_path", `The path "${shorten(path)}" ${problem}`);
}

/** Completes a sentence that starts with the path, or gives null for a path that disks can hold. */
export function pathSizeProblem(path: string): string | null {
  // The length comes first, so that the other checks only ever see a short path.
  if (path.length > MAX_PATH_CHARACTERS) {
    return `is longer than ${MAX_PATH_CHARACTERS.toLocaleString("en-US")} characters.`;
  }
  const segments = pathSegments(path);
  if (segments.length - 1 > MAX_FOLDERS) return `is more than ${MAX_FOLDERS} folders deep.`;
  if (segments.some((segment) => Buffer.byteLength(segment) > MAX_SEGMENT_BYTES)) {
    return `has a part longer than ${MAX_SEGMENT_BYTES} bytes.`;
  }
  return null;
}

/** Whether a path could lead out of the folder that it belongs in. */
export function isUnsafePath(path: string): boolean {
  const normalized = normalizeRelPath(path);
  return (
    normalized.startsWith("/") ||
    /^[A-Za-z]:/.test(normalized) ||
    normalized.includes("\0") ||
    normalized.split("/").includes("..")
  );
}

/** The parts of a path that name something. */
export function pathSegments(path: string): string[] {
  return normalizeRelPath(path)
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".");
}
