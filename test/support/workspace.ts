import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";

import { ArchiveError, type ArchiveErrorReason } from "../../src/archive/extract.ts";

/** `os.tmpdir()` reads TMPDIR on macOS and Linux, and TEMP or TMP on Windows. */
const TEMP_VARIABLES = ["TMPDIR", "TEMP", "TMP"] as const;

/** The variables that make a folder the system's temp folder, for this process or another. */
export function tempEnvironment(folder: string): Record<string, string> {
  return Object.fromEntries(TEMP_VARIABLES.map((name) => [name, folder]));
}

/**
 * Removes a folder that held a program which has run. Windows calls a process ended a moment before
 * it lets go of the program's file, so the removal is tried again for up to some seconds.
 */
export function removeProgramFolder(folder: string): Promise<void> {
  return rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

export interface Sandbox {
  /** Where a test puts its input zip. */
  readonly archive: string;
  /** A destination that does not exist yet. */
  readonly out: string;
  readonly dir: string;
}

export interface Workspace {
  /** The folder the code under test sees as the system's temp folder. */
  readonly temp: string;
  /** A fresh folder per test, so that "nothing written outside" can be checked on its siblings. */
  readonly sandbox: () => Promise<Sandbox>;
  readonly dispose: () => Promise<void>;
}

/**
 * Creates a folder for one test file and points the system temp folder inside it, so that tests
 * can check what the code leaves there without seeing other programs' files.
 */
export async function createWorkspace(): Promise<Workspace> {
  const root = await mkdtemp(join(tmpdir(), "satchel-test-"));
  const temp = join(root, "tmp");
  await mkdir(temp);
  const previous = TEMP_VARIABLES.map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, tempEnvironment(temp));
  let count = 0;
  return {
    temp,
    sandbox: async () => {
      count += 1;
      const dir = join(root, `case-${count}`);
      await mkdir(dir);
      return { archive: join(dir, "in.zip"), out: join(dir, "out", "pack"), dir };
    },
    dispose: async () => {
      for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await removeProgramFolder(root);
    },
  };
}

export async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** A path of this system with `/` between its parts, as Satchel stores paths. */
export function withSlashes(path: string): string {
  return path.split(sep).join("/");
}

/** Every file under a folder with its contents, by relative path with `/`. */
export async function tree(folder: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const entry of await readdir(folder, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = join(entry.parentPath, entry.name);
    result[withSlashes(relative(folder, full)).normalize("NFC")] = await readFile(full, "utf8");
  }
  return result;
}

/** Checks the reason, and that the message is one short line without temporary paths. */
export async function assertFails(
  work: Promise<unknown>,
  reason: ArchiveErrorReason,
  message?: RegExp,
): Promise<void> {
  await assert.rejects(work, (error: unknown) => {
    assert.ok(error instanceof ArchiveError, `expected ArchiveError, got ${String(error)}`);
    assert.equal(error.reason, reason, error.message);
    assert.doesNotMatch(error.message, /\n|satchel-7z-|nested-|input\.(7z|rar)/);
    assert.ok(error.message.length <= 300, `message is ${error.message.length} characters`);
    if (message) assert.match(error.message, message);
    return true;
  });
}
