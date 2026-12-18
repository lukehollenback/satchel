import { join } from "node:path";

import Database from "better-sqlite3";

const LOCK_FILE = "satchel.lock";
/**
 * Two processes that ask at the same instant each take a shared lock first and then block each
 * other, so without a wait both would be refused. This gives the loser time to let go.
 */
const CONTENTION_MS = 200;

export interface LibraryLock {
  release(): void;
}

/** Another process holds the lock. Nothing was changed, so trying again later is safe. */
export class LibraryLockedError extends Error {
  constructor(options?: ErrorOptions) {
    super(
      "Another Satchel process is using this library. Wait until it is done, or stop it first.",
      options,
    );
    this.name = "LibraryLockedError";
  }
}

/**
 * Takes the lock that lets one process at a time run jobs on a library (spec §2). Take it before
 * interrupted jobs are requeued, because a job that looks interrupted may be running elsewhere.
 *
 * The lock is an open transaction on a file of its own, so the operating system releases it when
 * the process dies, and readers of the real database are never blocked.
 */
export function acquireLibraryLock(dataDir: string): LibraryLock {
  const file = new Database(join(dataDir, LOCK_FILE), { timeout: CONTENTION_MS });
  try {
    file.exec("BEGIN EXCLUSIVE");
  } catch (cause) {
    file.close();
    if ((cause as { code?: string }).code === "SQLITE_BUSY") {
      throw new LibraryLockedError({ cause });
    }
    throw cause;
  }
  return { release: () => void file.close() };
}
