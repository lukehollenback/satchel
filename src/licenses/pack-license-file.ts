import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";

import { findOnDisk, isAccessError, isNotFound, readAtMost } from "../library-files.ts";
import { NO_LICENSE_FILES, type PackLicenseFindings } from "../query/license-copies.ts";
import { findOnlyAddress, hasHiddenWords, isLicenseFile } from "../rules/evidence.ts";
import { compareText, splitPath } from "../rules/path-parts.ts";
import { decodeText, isBlank } from "../rules/plain-text.ts";
import { isWebAddress } from "../rules/web-address.ts";
import { toPlainText } from "./page-text.ts";

const MAX_BYTES = 1024 * 1024;
const MAX_FILES = 20;

/** The license files whose text Satchel can read, by extension. */
const READABLE_TYPES: ReadonlyMap<string, string> = new Map([
  ["", "text/plain"],
  ["txt", "text/plain"],
  ["md", "text/markdown"],
  ["htm", "text/html"],
  ["html", "text/html"],
]);
/** Those that a person has to open. */
const OTHER_TYPES: ReadonlyMap<string, string> = new Map([
  ["pdf", "application/pdf"],
  ["rtf", "application/rtf"],
  ["doc", "application/msword"],
  ["docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  ["odt", "application/vnd.oasis.opendocument.text"],
]);

/** A file of a pack as it was imported. */
export interface RecordedFile {
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
}

/**
 * Looks into the license files in a pack's folder for what its license can take from them (spec
 * §7.1): the one nearest to the top that can be a copy, and an address that is all that a file
 * holds. A file that a person changed or removed since the import is left out.
 */
export async function readPackLicenseFiles(
  packFolder: string,
  files: readonly RecordedFile[],
): Promise<PackLicenseFindings> {
  const candidates = files
    .filter(({ path }) => isLicenseFile(path))
    .sort((a, b) => depthOf(a.path) - depthOf(b.path) || compareText(a.path, b.path))
    .slice(0, MAX_FILES);
  let { address, copy } = NO_LICENSE_FILES;
  for (const file of candidates) {
    const bytes = await readRecorded(packFolder, file);
    if (bytes === null) continue;
    const { path } = file;
    const ext = extensionOf(path);
    const content = decodeText(bytes);
    if (isBlank(content)) continue;
    const onlyAddress = findOnlyAddress(content);
    if (onlyAddress !== null) {
      if (isPlainAddress(onlyAddress)) address ??= onlyAddress;
      continue;
    }
    const mediaType = READABLE_TYPES.get(ext);
    if (mediaType !== undefined) {
      const text = toPlainText(bytes, mediaType);
      if (text !== null && !copy?.text) copy = { path, mediaType, text };
    } else {
      copy ??= { path, mediaType: OTHER_TYPES.get(ext) ?? "application/octet-stream", text: null };
    }
  }
  return { address, copy };
}

function depthOf(path: string): number {
  return path.split("/").length;
}

function extensionOf(path: string): string {
  return splitPath(path).ext;
}

/** An address that is stored must not carry words of its own, apart from the part after `#`. */
function isPlainAddress(url: string): boolean {
  return isWebAddress(url) && !hasHiddenWords(url, URL.parse(url)?.hash);
}

async function readRecorded(
  packFolder: string,
  { path, size, sha256 }: RecordedFile,
): Promise<Buffer | null> {
  if (size > MAX_BYTES) return null;
  try {
    const full = await findOnDisk(packFolder, path);
    if (full === null) return null;
    const stats = await lstat(full);
    if (!stats.isFile() || stats.size !== size) return null;
    const bytes = await readAtMost(full, size);
    return createHash("sha256").update(bytes).digest("hex") === sha256 ? bytes : null;
  } catch (error) {
    // Without this file the license only misses a text, which a person can add.
    if (isNotFound(error) || isAccessError(error)) return null;
    throw error;
  }
}
