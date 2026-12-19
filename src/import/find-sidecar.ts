import { setTimeout as delay } from "node:timers/promises";

import { SIDECAR_SUFFIX } from "../paths.ts";
import { type Sidecar, SidecarError } from "../sidecar/schema.ts";
import { openSidecar, readSidecarFile, type SidecarFile } from "../sidecar/sidecar-file.ts";
import { isInFlux } from "./snapshot.ts";

/** How long an import waits before it looks at an unusable sidecar again (spec §6.3). */
export const SIDECAR_PAUSE_MS = 2000;
const MAX_PAUSES = 15;

/** The sidecar that an import found, with its metadata or the reason why it cannot be used. */
export type FoundSidecar =
  { readonly file: SidecarFile; readonly sidecar: Sidecar } | RefusedSidecar;

export interface RefusedSidecar {
  readonly file: SidecarFile;
  readonly sidecar: null;
  readonly problem: string;
}

export type Pause = () => Promise<void>;

async function pauseForSidecar(): Promise<void> {
  await delay(SIDECAR_PAUSE_MS);
}

/**
 * Looks for the sidecar on the disk and not in the row, because one may have come or gone since the
 * scan. One that cannot be used may still be in the middle of being written, so it is refused only
 * once two looks in a row found the same, or after the last wait (AC-S14).
 */
export async function findSidecar(
  downloadsDir: string,
  archivePath: string,
  pause: Pause = pauseForSidecar,
): Promise<FoundSidecar | null> {
  let lastFingerprint: string | null = null;
  for (let pauses = 0; ; pauses += 1) {
    const isLastLook = pauses === MAX_PAUSES;
    try {
      const file = await readSidecarFile(downloadsDir, archivePath);
      if (file === null) return null;
      const found = await open(file);
      // A file that is refused unread, such as a link, does not become usable by waiting.
      const isFinal = found.sidecar !== null || "problem" in file.content;
      if (isFinal || isLastLook || file.fingerprint === lastFingerprint) return found;
      lastFingerprint = file.fingerprint;
    } catch (error) {
      // Windows lets a program that writes a file keep others from reading it.
      if (!isInFlux(error)) throw error;
      if (isLastLook) return await open(heldSidecar(archivePath));
      lastFingerprint = null;
    }
    await pause();
  }
}

/** Stands for a sidecar that was never read. No content has its fingerprint, so a scan looks again. */
function heldSidecar(archivePath: string): SidecarFile {
  return {
    path: `${archivePath}${SIDECAR_SUFFIX}`,
    fingerprint: "unread:held",
    content: { problem: "Another program is using the sidecar." },
  };
}

async function open(file: SidecarFile): Promise<FoundSidecar> {
  try {
    return { file, sidecar: await openSidecar(file) };
  } catch (error) {
    if (!(error instanceof SidecarError)) throw error;
    return { file, sidecar: null, problem: error.message };
  }
}
