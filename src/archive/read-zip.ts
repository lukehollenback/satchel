import { type Entry, getFileNameLowLevel, openPromise, type ZipFile } from "yauzl";

import {
  asArchiveError,
  type OpenArchive,
  type SourceEntry,
  shorten,
  type VisitEntry,
} from "./source.ts";

const UNIX_FILE_TYPE_MASK = 0o170000;
const UNIX_SYMLINK = 0o120000;
const UNICODE_PATH_FIELD = 0x7075;
const UTF8_FLAG = 0x0800;

/**
 * Lists a zip's central directory. Contents are only read when an entry is opened, which can be
 * done in any order. `label` is the archive's name for error messages.
 */
export async function openZip(
  path: string,
  label: string,
  visit: VisitEntry,
): Promise<OpenArchive> {
  const unreadable = `The zip archive "${shorten(label)}" could not be read.`;
  let zip: ZipFile;
  try {
    // Names stay raw bytes so the decoding rules below apply, not the library's strict check.
    zip = await openPromise(path, { decodeStrings: false, autoClose: false });
  } catch (cause) {
    throw asArchiveError(cause, unreadable);
  }
  // Closing the file can fail after everything was read, when no one is listening any more.
  zip.on("error", () => {});
  try {
    for await (const entry of zip.eachEntry()) visit(toSourceEntry(zip, entry));
  } catch (cause) {
    zip.close();
    throw asArchiveError(cause, unreadable);
  }
  return { finish: async () => {}, close: async () => zip.close() };
}

function toSourceEntry(zip: ZipFile, entry: Entry): SourceEntry {
  const path = decodeName(entry);
  forgetHeaderText(entry);
  const mode = (entry.externalFileAttributes >>> 16) & 0xffff;
  const isLink = (mode & UNIX_FILE_TYPE_MASK) === UNIX_SYMLINK;
  return {
    path,
    size: entry.uncompressedSize,
    kind: isLink ? "link" : path.endsWith("/") ? "directory" : "file",
    encrypted: entry.isEncrypted(),
    crc32: entry.crc32,
    // The library checks sizes but not checksums, which is why the caller has to.
    open: () => zip.openReadStreamPromise(entry),
  };
}

/**
 * Changes the entry to drop its name, extra fields and comment, which reading its contents does
 * not need. Together they can take 190 KB per entry, for every entry of a hostile archive.
 */
function forgetHeaderText(entry: Entry): void {
  const nothing = Buffer.alloc(0);
  entry.fileNameRaw = nothing;
  entry.extraFieldRaw = nothing;
  entry.extraFields = [];
  entry.fileCommentRaw = nothing;
  entry.fileName = "";
  entry.fileComment = "";
  entry.comment = "";
}

/**
 * Names are UTF-8 when flagged or when a Unicode path field says so, otherwise UTF-8 if the bytes
 * are valid, otherwise CP437. The library decodes the first and last cases and the middle one is
 * ours, because some archivers write UTF-8 without setting the flag.
 */
function decodeName(entry: Entry): string {
  const raw = entry.fileNameRaw;
  const flagged = (entry.generalPurposeBitFlag & UTF8_FLAG) !== 0;
  const unicodeField = entry.extraFields.some((field) => field.id === UNICODE_PATH_FIELD);
  if (!flagged && !unicodeField) {
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(raw).replaceAll("\\", "/");
    } catch {
      // Not valid UTF-8, so fall through to the library's CP437 decoding.
    }
  }
  return getFileNameLowLevel(entry.generalPurposeBitFlag, raw, entry.extraFields, false);
}
