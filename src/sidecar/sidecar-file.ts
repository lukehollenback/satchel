import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";

import { findOnDisk, isAccessError, isNotFound, readAtMost } from "../library-files.ts";
import { SIDECAR_SUFFIX } from "../paths.ts";
import { parseSidecar, type Sidecar, SidecarError } from "./schema.ts";

/** Larger sidecars are not read (spec §6). */
export const MAX_SIDECAR_BYTES = 32 * 1024 * 1024;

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

export function fingerprintOf(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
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
    if (stats.size > MAX_SIDECAR_BYTES) {
      return refuse("It is larger than 32 MiB.", `${stats.size}:${stats.mtimeMs}`);
    }
    const bytes = await readAtMost(full, stats.size);
    const fingerprint = fingerprintOf(bytes);
    return { path, fingerprint, content: { bytes } };
  } catch (error) {
    if (isNotFound(error)) return null;
    if (isAccessError(error)) return refuse("Access to it was denied.", "denied");
    throw error;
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
