import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";

import { findOnDisk, isAccessError, isNotFound, readAtMost } from "../library-files.ts";
import { SIDECAR_SUFFIX } from "../paths.ts";
import { inTurns } from "../turns.ts";
import { readSidecarText, type Sidecar, SidecarError } from "./schema.ts";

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
  try {
    const full = await findOnDisk(downloadsDir, path);
    return full === null ? null : { path, ...(await readContent(full)) };
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

/** The fingerprint of whatever has this full path now, or null when nothing has it. */
export async function fingerprintAt(path: string): Promise<string | null> {
  try {
    return (await readContent(path)).fingerprint;
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

async function readContent(full: string): Promise<Omit<SidecarFile, "path">> {
  const refuse = (problem: string, look: string) => ({
    fingerprint: `unread:${look}`,
    content: { problem },
  });
  try {
    const stats = await lstat(full);
    if (!stats.isFile()) return refuse("The sidecar is a link or another special file.", "special");
    if (stats.size > MAX_SIDECAR_BYTES) {
      return refuse("The sidecar is larger than 32 MiB.", `${stats.size}:${stats.mtimeMs}`);
    }
    const bytes = await readAtMost(full, stats.size);
    const fingerprint = fingerprintOf(bytes);
    return { fingerprint, content: { bytes } };
  } catch (error) {
    if (isAccessError(error)) return refuse("Access to the sidecar was denied.", "denied");
    throw error;
  }
}

/** Turns the content of a sidecar into its metadata. Throws a `SidecarError` for a person to read. */
export async function openSidecar({ content }: SidecarFile): Promise<Sidecar> {
  if ("problem" in content) throw new SidecarError(content.problem);
  return inTurns(readSidecarText(decode(content.bytes)));
}

/** Accepts a byte order mark, which some editors add. */
function decode(bytes: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (cause) {
    throw new SidecarError("The sidecar is not UTF-8 text.", { cause });
  }
}
