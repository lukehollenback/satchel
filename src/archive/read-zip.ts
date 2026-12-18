import { Readable } from "node:stream";
import { crc32 } from "node:zlib";

import { type Entry, getFileNameLowLevel, openPromise, type ZipFile } from "yauzl";

import { ArchiveError, type SourceEntry } from "./source.ts";

const UNIX_FILE_TYPE_MASK = 0o170000;
const UNIX_SYMLINK = 0o120000;
const UNICODE_PATH_FIELD = 0x7075;
const UTF8_FLAG = 0x0800;

export interface OpenZip {
  readonly entries: readonly SourceEntry[];
  readonly close: () => void;
}

/** Reads a zip's central directory. Contents are only read when an entry is opened. */
export async function openZip(path: string): Promise<OpenZip> {
  let zip: ZipFile;
  try {
    // Names stay raw bytes so the decoding rules below apply, not the library's strict check.
    zip = await openPromise(path, { decodeStrings: false, autoClose: false });
  } catch (cause) {
    throw new ArchiveError("corrupt", `The zip archive "${path}" could not be opened.`, { cause });
  }
  try {
    const entries = await readEntries(zip);
    return { entries, close: () => zip.close() };
  } catch (cause) {
    zip.close();
    if (cause instanceof ArchiveError) throw cause;
    throw new ArchiveError("corrupt", `The zip archive "${path}" could not be read.`, { cause });
  }
}

function readEntries(zip: ZipFile): Promise<SourceEntry[]> {
  return new Promise((resolve, reject) => {
    const entries: SourceEntry[] = [];
    zip.on("error", reject);
    zip.on("end", () => resolve(entries));
    zip.on("entry", (entry: Entry) => {
      entries.push(toSourceEntry(zip, entry));
      zip.readEntry();
    });
    zip.readEntry();
  });
}

function toSourceEntry(zip: ZipFile, entry: Entry): SourceEntry {
  const path = decodeName(entry);
  const mode = (entry.externalFileAttributes >>> 16) & 0xffff;
  const isLink = (mode & UNIX_FILE_TYPE_MASK) === UNIX_SYMLINK;
  return {
    path,
    size: entry.uncompressedSize,
    kind: isLink ? "link" : path.endsWith("/") ? "directory" : "file",
    encrypted: entry.isEncrypted(),
    open: async () => Readable.from(verifyCrc(await zip.openReadStreamPromise(entry), entry)),
  };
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

/** The library checks sizes but not checksums, so damaged data would otherwise pass as good. */
async function* verifyCrc(stream: Readable, entry: Entry): AsyncGenerator<Buffer> {
  let crc = 0;
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    crc = crc32(chunk, crc);
    yield chunk;
  }
  if (crc !== entry.crc32) {
    throw new Error(`The checksum of "${entry.fileName}" does not match its contents.`);
  }
}
