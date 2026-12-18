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
 * Takes the lock that lets one process at a time change a library (spec §2). Take it before the
 * database is opened for writing and before interrupted jobs are requeued, because a job that
 * looks interrupted may be running elsewhere.
 *
 * The lock is an open transaction on a file of its own, so the operating system releases it when
 * the process dies, and readers of the real database are never blocked.
 *
 * The process that holds the lock must never open and close the lock file in any other way, not
 * even to copy or hash it. POSIX drops all of a process's locks on a file as soon as the process
 * closes any handle to that file, so the library would be unlocked without an error.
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
