import { splitPath } from "./rules/path-parts.ts";

/** Archive types the importer recognizes by extension. */
export const ARCHIVE_EXTENSIONS = [".zip", ".7z", ".rar"] as const;

/** What the name of an archive or folder gets to name its sidecar (spec §6). */
export const SIDECAR_SUFFIX = ".satchel.json";

/** An original that an export kept (spec §6.5). Only its name says so. */
const ORIGINAL = /\.satchel\.original(-\d+)?\.json$/i;

const PARTIAL_EXTENSIONS: ReadonlySet<string> = new Set(["part", "crdownload", "tmp"]);
const SYSTEM_NAMES: ReadonlySet<string> = new Set(["__macosx", "thumbs.db", "desktop.ini"]);

const FORBIDDEN_CHARACTERS = /[<>:"|?*\p{Cc}]/gu;
const DEVICE_NAMES = /^(con|prn|aux|nul|conin\$|conout\$|(com|lpt)[1-9\u00b9\u00b2\u00b3])$/i;

/** Backslashes become slashes, text is composed to NFC, and leading `./` is dropped. */
export function normalizeRelPath(path: string): string {
  let result = path.replaceAll("\\", "/").normalize("NFC");
  while (result.startsWith("./")) result = result.slice(2);
  return result;
}

/**
 * Hidden entries, downloads still in progress, files an operating system leaves behind, and the
 * originals of sidecars.
 */
export function isIgnoredName(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    name.startsWith(".") ||
    PARTIAL_EXTENSIONS.has(splitPath(name).ext) ||
    SYSTEM_NAMES.has(lower) ||
    ORIGINAL.test(name)
  );
}

/** Whether a file has the name of an archive that the importer recognizes. */
export function isArchiveName(name: string): boolean {
  return (ARCHIVE_EXTENSIONS as readonly string[]).includes(`.${splitPath(name).ext}`);
}

/** The name in `downloads/` that a file is in, or that it has itself. */
export function topNameOf(path: string): string {
  return normalizeRelPath(path).split("/", 1)[0] ?? "";
}

/** The archive or folder that a name belongs to, which is the name itself unless it is a sidecar. */
export function packOf(name: string): string {
  return name.endsWith(SIDECAR_SUFFIX) ? name.slice(0, -SIDECAR_SUFFIX.length) : name;
}

/** The path that the sidecar at a path gets when an export replaces it. The first one has no number. */
export function originalOf(sidecarPath: string, number: number): string {
  const base = sidecarPath.slice(0, -SIDECAR_SUFFIX.length);
  return `${base}.satchel.original${number === 1 ? "" : `-${number}`}.json`;
}

/**
 * The form in which names are compared. Going through both cases makes `ß` equal to `ss`, and all
 * forms of sigma equal, as case-insensitive disks do.
 */
export function foldCase(name: string): string {
  return name.normalize("NFD").toLowerCase().toUpperCase().normalize("NFC");
}

/** The folders that a stored path is in, from the outermost one. */
export function foldersAbove(path: string): string[] {
  const segments = path.split("/").slice(0, -1);
  return segments.map((_, n) => segments.slice(0, n + 1).join("/"));
}

/**
 * A path that any common file system can hold. Windows rules apply everywhere so that a pack
 * extracted on Linux still copies cleanly to a Windows or macOS disk later.
 */
export function toSafeRelPath(path: string): string {
  return normalizeRelPath(path).split("/").map(toSafeSegment).join("/");
}

function toSafeSegment(segment: string): string {
  const cleaned = segment.replace(FORBIDDEN_CHARACTERS, "_").replace(/[. ]+$/, "");
  if (cleaned === "") return "_";
  // Windows reserves a device name even when spaces or an extension follow it.
  const dot = cleaned.indexOf(".");
  const base = dot === -1 ? cleaned : cleaned.slice(0, dot);
  if (!DEVICE_NAMES.test(base.trimEnd())) return cleaned;
  return `${base}_${dot === -1 ? "" : cleaned.slice(dot)}`;
}

/** Metadata that macOS archivers add: `__MACOSX/` folders, `._*` files and `.DS_Store`. */
export function isArchiveLeftover(path: string): boolean {
  const segments = normalizeRelPath(path).split("/");
  const name = segments.at(-1) ?? "";
  return segments.includes("__MACOSX") || name.startsWith("._") || name === ".DS_Store";
}

const MAX_SLUG = 100;

/** Lowercase ASCII words joined by `-`, short enough for a folder name. Never empty. */
export function slugify(text: string): string {
  const slug = text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, MAX_SLUG + 1)
    .replace(/^-+/, "")
    .slice(0, MAX_SLUG)
    .replace(/-+$/, "");
  return slug === "" ? "untitled" : slug;
}
