import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, open } from "node:fs/promises";

import { findOnDisk, isAccessError, isNotFound } from "../import/library-files.ts";
import { SIDECAR_SUFFIX } from "../paths.ts";
import { parseSidecar, type Sidecar, SidecarError } from "./schema.ts";

const MAX_BYTES = 32 * 1024 * 1024;

/** A sidecar as it is on disk, read and checked as far as that is safe. */
export interface SidecarFile {
  /** Its stored path in `downloads/`. */
  readonly path: string;
  /**
   * The sha256 of its content. For a file that is never read it is made from what can be seen
   * from outside, so that a later change is noticed all the same.
   */
  readonly fingerprint: string;
  readonly content: { readonly bytes: Buffer } | { readonly problem: string };
}

/** Looks for the sidecar beside an archive or folder in `downloads/`. Null when there is none. */
export async function readSidecarFile(
  downloadsDir: string,
  archivePath: string,
): Promise<SidecarFile | null> {
  const path = `${archivePath}${SIDECAR_SUFFIX}`;
  const refuse = (problem: string, look: string): SidecarFile => ({
    path,
    fingerprint: `unread:${look}`,
    content: { problem },
  });
  try {
    const full = await findOnDisk(downloadsDir, path);
    if (full === null) return null;
    const stats = await lstat(full);
    if (!stats.isFile()) return refuse("It is a link or another special file.", "special");
    if (stats.size > MAX_BYTES) {
      return refuse("It is larger than 32 MiB.", `${stats.size}:${stats.mtimeMs}`);
    }
    const bytes = await readAtMost(full, stats);
    const fingerprint = createHash("sha256").update(bytes).digest("hex");
    return { path, fingerprint, content: { bytes } };
  } catch (error) {
    if (isNotFound(error)) return null;
    if (isAccessError(error)) return refuse("Access to it was denied.", "denied");
    throw error;
  }
}

/** Never reads more than the size that was checked, even when the file grows meanwhile. */
async function readAtMost(path: string, { size }: Stats): Promise<Buffer> {
  // A link put there after the check is refused by the system. Windows has no such flag.
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const bytes = Buffer.alloc(size);
    let length = 0;
    while (length < size) {
      const { bytesRead } = await handle.read(bytes, length, size - length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    return bytes.subarray(0, length);
  } finally {
    await handle.close();
  }
}

/** Turns the content of a sidecar into its metadata. Throws a `SidecarError` for a person to read. */
export function openSidecar({ path, content }: SidecarFile): Sidecar {
  try {
    if ("problem" in content) throw new SidecarError(content.problem);
    return parseSidecar(decode(content.bytes));
  } catch (cause) {
    if (!(cause instanceof SidecarError)) throw cause;
    throw new SidecarError(`"${path}" was not applied. ${cause.message}`, { cause });
  }
}

/** Accepts a byte order mark, which some editors add. */
function decode(bytes: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (cause) {
    throw new SidecarError("The sidecar is not UTF-8 text.", { cause });
  }
}
