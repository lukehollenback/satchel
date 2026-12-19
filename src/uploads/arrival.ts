import { copyFile, link, lstat, mkdir, readdir, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";

import { foldCase } from "../archive/pack-names.ts";
import type { Config } from "../config.ts";
import { isIgnoredName } from "../import/discover.ts";
import { flushFiles, flushFolders } from "../import/flush.ts";
import { mapConcurrent } from "../import/map-concurrent.ts";
import { pathExists, removeFolderInside } from "../library-files.ts";
import { foldersAbove, packOf } from "../paths.ts";
import { TEMP_FOLDER } from "../query/packs.ts";
import { NamesRefusedError } from "./errors.ts";
import { nameExists } from "./names.ts";

// How an upload gets from its own folder into `downloads/` (spec §11.3). The name of the hidden
// folder is the only record of how far it got, so a kill can never leave the two in disagreement.

/** An upload that is whole and committed. Its names are being given. */
const READY_PREFIX = ".satchel-upload-";
/** An upload that is being copied from another disk, so it can be incomplete. */
const COPY_PREFIX = ".satchel-copy-";
const HIDDEN_NAME = /^(\.satchel-(?:upload|copy)-)[0-9A-HJKMNP-TV-Z]{26}$/;
const COPIES_AT_ONCE = 4;
const MAX_NAMES_SHOWN = 5;

export interface WholeUpload {
  readonly id: string;
  /** Where its files are, with the paths that they get in `downloads/`. */
  readonly folder: string;
  readonly paths: readonly string[];
}

/** Names that were given could not be taken back, so the next start has to go on from there. */
export class HalfAddedError extends Error {
  constructor(errors: readonly unknown[]) {
    super(
      "The upload was only partly added to downloads, and could not be taken back. The next start of Satchel adds the rest.",
      { cause: new AggregateError(errors) },
    );
    this.name = "HalfAddedError";
  }
}

export function uploadsFolderOf({ libraryRoot }: Config): string {
  return join(libraryRoot, TEMP_FOLDER, "uploads");
}

/** Those of the names that `downloads/` has, in whatever case or Unicode form (AC-U50). */
export async function findTaken(
  downloadsDir: string,
  names: readonly string[],
): Promise<readonly string[]> {
  const taken = new Set((await readdir(downloadsDir)).map(foldCase));
  return names.filter((name) => taken.has(foldCase(name)));
}

/**
 * Brings a whole upload into a hidden folder of `downloads/`, and gives the path of that. Everything
 * that needs room on the disk happens here. When it fails, the upload is where it was.
 */
export async function bringNear(
  downloadsDir: string,
  { id, folder, paths }: WholeUpload,
): Promise<string> {
  const ready = join(downloadsDir, `${READY_PREFIX}${id}`);
  await flushTree(folder, paths);
  try {
    await rename(folder, ready);
    return ready;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
  }
  const copy = join(downloadsDir, `${COPY_PREFIX}${id}`);
  try {
    await copyTree(folder, copy, paths);
    await flushTree(copy, paths);
    await rename(copy, ready);
  } catch (error) {
    await removeFolderInside(downloadsDir, copy);
    throw error;
  }
  return ready;
}

/** Undoes `bringNear`. */
export async function bringBack(
  downloadsDir: string,
  ready: string,
  { folder }: WholeUpload,
): Promise<void> {
  // After a copy the files are still in their first place.
  if (await pathExists(folder)) await removeFolderInside(downloadsDir, ready);
  else await rename(ready, folder);
}

/** Removes the hidden folder, once the names are on the disk and it is not needed to repeat them. */
export async function forgetReady(downloadsDir: string, ready: string): Promise<void> {
  await flushFolders([downloadsDir]);
  await removeFolderInside(downloadsDir, ready);
}

/**
 * Gives everything in the hidden folder its name in `downloads/`, sidecars first, so whoever finds
 * an archive or folder finds its sidecar on the disk too (AC-U52). One listing can still miss it
 * (AC-U59). All names are given or none. It can be repeated after it was cut off.
 */
export async function giveNames(
  downloadsDir: string,
  ready: string,
  names: readonly string[],
): Promise<void> {
  const isSidecar = (name: string): boolean => packOf(name) !== name;
  const inOrder = [...names.filter(isSidecar), ...names.filter((name) => !isSidecar(name))];
  const given: (() => Promise<void>)[] = [];
  try {
    for (const name of inOrder) {
      given.push(await giveName(join(ready, name), join(downloadsDir, name), name));
    }
  } catch (error) {
    const failures: unknown[] = [];
    for (const takeBack of given.toReversed()) {
      try {
        await takeBack();
      } catch (failure) {
        failures.push(failure);
      }
    }
    if (failures.length > 0) throw new HalfAddedError([error, ...failures]);
    throw error;
  }
}

/** Gives one name, and returns what takes it back. */
async function giveName(from: string, to: string, name: string): Promise<() => Promise<void>> {
  if (!(await lstat(from)).isDirectory()) {
    try {
      // Unlike a rename, a link never replaces what has the name already.
      await link(from, to);
      return () => unlink(to);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        // After a kill, the next start finds the names that were given before.
        if (await isSameFile(from, to)) return () => unlink(to);
        throw new NamesRefusedError([nameExists(name)]);
      }
      // Not every disk has hard links, and systems say so in many ways. If it is something else,
      // the rename fails too and says what.
    }
  }
  if (await pathExists(to)) throw new NamesRefusedError([nameExists(name)]);
  try {
    await rename(from, to);
  } catch (error) {
    // Something came in between, and the system puts no folder over it.
    if (await pathExists(to)) throw new NamesRefusedError([nameExists(name)]);
    throw error;
  }
  return () => rename(to, from);
}

async function isSameFile(a: string, b: string): Promise<boolean> {
  const [one, other] = await Promise.all([lstat(a, { bigint: true }), lstat(b, { bigint: true })]);
  return one.ino === other.ino && one.dev === other.dev;
}

async function flushTree(root: string, paths: readonly string[]): Promise<void> {
  await flushFiles(paths.map((path) => join(root, path)));
  const folders = [...new Set(paths.flatMap(foldersAbove))];
  await flushFolders([root, ...folders.map((folder) => join(root, folder))]);
}

async function copyTree(from: string, to: string, paths: readonly string[]): Promise<void> {
  await mkdir(to);
  for (const folder of new Set(paths.map((path) => dirname(join(to, path))))) {
    await mkdir(folder, { recursive: true });
  }
  await mapConcurrent(paths, COPIES_AT_ONCE, (path) => copyFile(join(from, path), join(to, path)));
}

/**
 * Finishes the uploads that a killed process had committed, and removes all others (AC-U53, AC-U57).
 * Call it with the library lock held and before any scan. What fails is told and tried again by the
 * next start, because a leftover is no reason not to start.
 */
export async function finishUploads(config: Config, line: (text: string) => void): Promise<void> {
  const { libraryRoot, downloadsDir } = config;
  const attempt = async (task: string, work: () => Promise<void>): Promise<void> => {
    try {
      await work();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      line(
        `An upload that was cut off could not be ${task}. The next start tries again: ${reason}`,
      );
    }
  };
  await attempt("removed", () =>
    removeFolderInside(join(libraryRoot, TEMP_FOLDER), uploadsFolderOf(config)),
  );
  for (const { folder, isReady } of await listHiddenFolders(downloadsDir)) {
    if (isReady) await attempt("finished", () => finishUpload(downloadsDir, folder, line));
    else await attempt("removed", () => removeFolderInside(downloadsDir, folder));
  }
}

async function listHiddenFolders(
  downloadsDir: string,
): Promise<readonly { readonly folder: string; readonly isReady: boolean }[]> {
  try {
    const entries = await readdir(downloadsDir, { withFileTypes: true });
    return entries.flatMap((entry) => {
      const prefix = entry.isDirectory() ? HIDDEN_NAME.exec(entry.name)?.[1] : undefined;
      if (prefix === undefined) return [];
      return [{ folder: join(downloadsDir, entry.name), isReady: prefix === READY_PREFIX }];
    });
  } catch (error) {
    // The scan tells that the folder is missing or cannot be read, and goes on trying.
    if ((error as NodeJS.ErrnoException).code !== undefined) return [];
    throw error;
  }
}

/**
 * Each archive or folder goes with its sidecar, and one whose name is taken holds up no other. A
 * sidecar that was renamed before the kill is not in the hidden folder any more, so it stays (§11.3).
 */
async function finishUpload(
  downloadsDir: string,
  ready: string,
  line: (text: string) => void,
): Promise<void> {
  const names = (await readdir(ready)).filter((name) => !isIgnoredName(name)).sort();
  const added: string[] = [];
  const taken: string[] = [];
  for (const [pack, together] of Map.groupBy(names, packOf)) {
    try {
      await giveNames(downloadsDir, ready, together);
      added.push(pack);
    } catch (error) {
      if (!(error instanceof NamesRefusedError)) throw error;
      taken.push(pack);
    }
  }
  await forgetReady(downloadsDir, ready);
  if (added.length > 0) {
    line(`An upload was cut off while it was added, and is complete now → ${listNames(added)}`);
  }
  if (taken.length > 0) {
    line(`Uploaded but not added, because downloads has the name already → ${listNames(taken)}`);
  }
}

function listNames(names: readonly string[]): string {
  const more = names.length - MAX_NAMES_SHOWN;
  return `${names.slice(0, MAX_NAMES_SHOWN).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}
