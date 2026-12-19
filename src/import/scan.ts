import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { hashFile, hashFolder } from "../archive/hash.ts";
import type { Config } from "../config.ts";
import { type Context, IMPORTER, withActor } from "../context.ts";
import { inTransaction } from "../db/database.ts";
import { findOnDisk, isAccessError, pathExists, walkFiles } from "../library-files.ts";
import { normalizeRelPath } from "../paths.ts";
import { packNameOf } from "../plan-assets.ts";
import { forgetCopy, listCopies, rememberCopy } from "../query/archive-copies.ts";
import {
  type ArchiveRow,
  type ArchiveStats,
  addArchive,
  enqueueImport,
  findArchiveByHash,
  findReplaceableArchive,
  listArchives,
  replaceArchiveContent,
  retryFailedArchive,
  type SeenArchive,
  updateArchiveLocation,
} from "../query/archives.ts";
import { listFilePresence, recordFilePresence } from "../query/assets.ts";
import { listImportedPacks } from "../query/packs.ts";
import type { Candidate, Discovery, RecordedPaths } from "../rules/find-packs.ts";
import { readSidecarFile } from "../sidecar/sidecar-file.ts";
import { discoverCandidates } from "./discover.ts";
import { markerName, removeMarker } from "./import-marker.ts";
import { chooseSidecarAction, type SidecarAction, takeSidecarAction } from "./late-sidecar.ts";
import { isInFlux, isSameSnapshot, matchesRow, takeSnapshot } from "./snapshot.ts";

export interface ScanResult {
  /**
   * New archives, new content for a failed or held one, failures worth trying again, and held
   * ones that got a usable sidecar.
   */
  readonly queued: number;
  readonly known: number;
  readonly moved: number;
  /** Archives and sidecars that were still changing. The next scan tries them again. */
  readonly unsettled: readonly string[];
  /** What the disk refused to read in `downloads/`. */
  readonly unreadable: readonly string[];
  /** Folders of imported packs that could not be checked for missing files. */
  readonly unreadablePacks: readonly string[];
  readonly looseFiles: readonly string[];
  readonly waitingSidecars: readonly string[];
}

/** Another program keeps a sidecar from being read, so nothing is known about it for now. */
const HELD = Symbol("held");
/** The fingerprint of a sidecar, or null without one. */
type SidecarLook = string | null | typeof HELD;

/** A candidate as it looked when the scan first saw it. */
interface Sighting {
  readonly candidate: Candidate;
  readonly snapshot: ArchiveStats | null;
  readonly sidecar: SidecarLook;
}

type Outcome = "queued" | "known" | "moved";

export interface ScanOptions {
  readonly settleMs: number;
  /**
   * Stops the scan between archives, while it waits for files to settle and while it hashes. It
   * then rejects with the signal's `AbortError`, and what was recorded before is whole.
   */
  readonly signal?: AbortSignal;
  /** Called each time something was queued, so the runner can start before the scan ends. */
  readonly onQueued?: () => void;
  /**
   * Whether to flag the files of imported packs that are gone, and clear the flag on those that
   * returned. It walks every imported pack, and is nearly all of the time of a scan of a large
   * library, so the scans that a change caused leave it to the periodic ones. Default true.
   */
  readonly checkMissing?: boolean;
}

/**
 * Compares `downloads/` with the database and queues what is new (spec §5.1). It never changes
 * anything in `downloads/`. The caller must wake the runner afterwards.
 */
export async function scanDownloads(
  ctx: Context,
  config: Config,
  options: ScanOptions,
): Promise<ScanResult> {
  const { signal, onQueued } = options;
  const importer = withActor(ctx, IMPORTER);
  const { downloadsDir } = config;
  const discovery = await lookAtDownloads(config, await listArchives(ctx));
  const unreadable = [...discovery.unreadable];
  /** Runs a look at one candidate. One that the disk refuses is reported and gives undefined. */
  const unlessRefused = async <T>(path: string, work: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await work();
    } catch (error) {
      if (!isAccessError(error)) throw error;
      unreadable.push(path);
      return undefined;
    }
  };
  const look = (candidate: Candidate): Promise<Sighting | undefined> =>
    unlessRefused(candidate.path, async () => ({
      candidate,
      snapshot: await takeSnapshot(downloadsDir, candidate.path, candidate.kind),
      sidecar: await lookAtSidecar(downloadsDir, candidate),
    }));

  const sightings: Sighting[] = [];
  for (const candidate of discovery.candidates) {
    signal?.throwIfAborted();
    const sighting = await look(candidate);
    if (sighting !== undefined) sightings.push(sighting);
  }
  const { changed, known, waiting } = await sortSightings(importer, sightings);
  const outcomes = new Map<string, Outcome>(known.map((path) => [path, "known"]));
  onQueued?.();
  const unsettled = [...waiting];

  // One wait covers the whole batch, however many archives and sidecars are new.
  if (changed.length > 0 || (await listSidecarWork(importer, sightings)).length > 0) {
    await delay(options.settleMs, undefined, signal === undefined ? {} : { signal });
  }
  const settled: Sighting[] = [];
  for (const sighting of changed) {
    signal?.throwIfAborted();
    const now = await look(sighting.candidate);
    if (now === undefined) continue;
    // Its import will need the whole sidecar, because the names in it decide the folder.
    const isSettled =
      isSameSnapshot(sighting.snapshot, now.snapshot) &&
      now.sidecar !== HELD &&
      sighting.sidecar === now.sidecar;
    if (isSettled) settled.push(sighting);
    else unsettled.push(sighting.candidate.path);
  }

  const byPath = new Map(sightings.map((sighting) => [sighting.candidate.path, sighting]));
  // Each archive is recorded as soon as it is hashed, so stopping a long first scan loses little.
  for (const sighting of settled) {
    signal?.throwIfAborted();
    const { path } = sighting.candidate;
    const seen = await unlessRefused(path, () => identify(downloadsDir, sighting, signal));
    if (seen === undefined) continue;
    if (seen === null) {
      unsettled.push(path);
      continue;
    }
    // Checked again after the hash, so an abort that came during it records nothing.
    signal?.throwIfAborted();
    outcomes.set(path, await recordSeen(importer, seen, byPath));
    onQueued?.();
  }

  // This comes last, because a moved archive must be known at its new path first.
  for (const { id, sighting, action } of await listSidecarWork(importer, sightings)) {
    signal?.throwIfAborted();
    const { path, sidecarPath } = sighting.candidate;
    const { sidecar: fingerprint } = sighting;
    const isSettled =
      action !== "wait" &&
      fingerprint !== HELD &&
      (await lookAtSidecar(downloadsDir, sighting.candidate)) === fingerprint;
    const isQueued = isSettled
      ? await unlessHeld(() =>
          takeSidecarAction(importer, config, { id, path, sidecarPath, fingerprint }, action),
        )
      : HELD;
    if (isQueued === HELD) unsettled.push(sidecarPath ?? path);
    else if (isQueued) outcomes.set(path, "queued");
  }

  const count = (outcome: Outcome): number =>
    [...outcomes.values()].filter((other) => other === outcome).length;
  return {
    queued: count("queued"),
    known: count("known"),
    moved: count("moved"),
    unsettled: unsettled.sort(),
    unreadable: unreadable.sort(),
    unreadablePacks:
      options.checkMissing === false ? [] : await refreshMissingFiles(importer, config),
    looseFiles: discovery.looseFiles,
    waitingSidecars: discovery.waitingSidecars,
  };
}

/**
 * Finds what is in `downloads/` without changing anything. `rows` is every recorded archive, which
 * decide which folders stay packs and which stay organizers (spec §5.1).
 */
export async function lookAtDownloads(
  { libraryRoot, downloadsDir }: Config,
  rows: readonly ArchiveRow[],
): Promise<Discovery> {
  // An unmounted disk looks just like an empty library, and every file would count as missing.
  if (!(await pathExists(libraryRoot))) {
    throw new Error(`The LIBRARY_ROOT folder "${libraryRoot}" does not exist or is not mounted.`);
  }
  return discoverCandidates(downloadsDir, recordedPaths(rows));
}

function recordedPaths(rows: readonly ArchiveRow[]): RecordedPaths {
  const pathsOf = (kind: ArchiveRow["kind"]): string[] =>
    rows.filter((row) => row.kind === kind).map((row) => row.path);
  return { archives: pathsOf("archive"), folders: pathsOf("folder") };
}

async function lookAtSidecar(
  downloadsDir: string,
  { path, sidecarPath }: Candidate,
): Promise<SidecarLook> {
  if (sidecarPath === null) return null;
  return unlessHeld(async () => (await readSidecarFile(downloadsDir, path))?.fingerprint ?? null);
}

/** Gives `HELD` when another program keeps the sidecar that `work` reads first (AC-S15). */
async function unlessHeld<T>(work: () => Promise<T>): Promise<T | typeof HELD> {
  try {
    return await work();
  } catch (error) {
    if (isInFlux(error)) return HELD;
    throw error;
  }
}

interface SidecarWork {
  readonly id: string;
  readonly sighting: Sighting;
  /** `wait` leaves a sidecar that is held to the next scan. */
  readonly action: SidecarAction | "wait";
}

/**
 * Compares the sidecars with what is recorded about them. An archive can be unchanged and still
 * have a new sidecar, so every sighting that matches its row is checked.
 */
async function listSidecarWork(
  ctx: Context,
  sightings: readonly Sighting[],
): Promise<readonly SidecarWork[]> {
  const rowsByPath = Map.groupBy(await listArchives(ctx), (row) => row.path);
  return sightings.flatMap((sighting) => {
    const { path, kind, sidecarPath } = sighting.candidate;
    const row = rowsByPath
      .get(path)
      ?.find((other) => other.kind === kind && matchesRow(other, sighting.snapshot));
    if (row === undefined) return [];
    const action = chooseSidecarWork(row, sidecarPath, sighting.sidecar);
    return action ? [{ id: row.id, sighting, action }] : [];
  });
}

function chooseSidecarWork(
  row: ArchiveRow,
  sidecarPath: string | null,
  look: SidecarLook,
): SidecarWork["action"] | null {
  if (look !== HELD) return chooseSidecarAction(row, sidecarPath, look);
  // An import that is still to come waits for the sidecar itself.
  return row.state === "imported" || row.state === "held" ? "wait" : null;
}

/**
 * Separates archives that match their row, by path, size and time, from those to look into. A copy
 * that still looks as it did when it was read is known too, as long as its original is in place.
 * Without the original it has to be read, since it may be where the archive moved to.
 */
async function sortSightings(
  ctx: Context,
  sightings: readonly Sighting[],
): Promise<{
  readonly changed: readonly Sighting[];
  /** Their paths, like those in `waiting`. */
  readonly known: readonly string[];
  readonly waiting: readonly string[];
}> {
  const allRows = await listArchives(ctx);
  const rowsByPath = Map.groupBy(allRows, (row) => row.path);
  const rowsByHash = new Map(allRows.map((row) => [row.sha256, row]));
  const copies = new Map((await listCopies(ctx)).map((copy) => [copy.path, copy]));
  const snapshots = new Map(sightings.map((item) => [item.candidate.path, item.snapshot]));
  const isKnownCopy = ({ candidate, snapshot }: Sighting): boolean => {
    const copy = copies.get(candidate.path);
    if (copy?.kind !== candidate.kind || !isSameSnapshot(copy, snapshot)) return false;
    const original = rowsByHash.get(copy.sha256);
    return original !== undefined && matchesRow(original, snapshots.get(original.path) ?? null);
  };
  const changed: Sighting[] = [];
  const waiting: string[] = [];
  const known: string[] = [];
  for (const sighting of sightings) {
    const { path, kind } = sighting.candidate;
    const rows = (rowsByPath.get(path) ?? []).filter((row) => row.kind === kind);
    const row = rows.find((candidate) => matchesRow(candidate, sighting.snapshot));
    if (row && row.failure === null) {
      known.push(path);
      await ensureJob(ctx, row);
    } else if (row) {
      // Its import failed because of the archive itself, so only its hash can tell what it is now.
      changed.push(sighting);
    } else if (rows.some((candidate) => candidate.state === "queued")) {
      // Its import is about to fail, because the content is no longer what was hashed. Only then
      // can the new content take over the row, so nothing is left behind.
      waiting.push(path);
    } else if (isKnownCopy(sighting)) {
      known.push(path);
    } else {
      changed.push(sighting);
    }
  }
  return { changed, known, waiting };
}

/** Gives a queued archive a job if it lost its own. An active job is found by its dedupe key. */
async function ensureJob(ctx: Context, row: ArchiveRow): Promise<void> {
  if (row.state === "queued") await enqueueImport(ctx, row.id);
}

/** Hashes a settled candidate, or gives null when it changed meanwhile. */
async function identify(
  downloadsDir: string,
  sighting: Sighting,
  signal: AbortSignal | undefined,
): Promise<SeenArchive | null> {
  const { candidate, snapshot } = sighting;
  if (snapshot === null) return null;
  const full = await findOnDisk(downloadsDir, candidate.path);
  if (full === null) return null;
  let sha256: string;
  try {
    sha256 =
      candidate.kind === "archive"
        ? await hashFile(full, signal)
        : (await hashFolder(full, signal)).sha256;
  } catch (error) {
    if (isInFlux(error)) return null;
    throw error;
  }
  const after = await takeSnapshot(downloadsDir, candidate.path, candidate.kind);
  return isSameSnapshot(snapshot, after) ? { ...candidate, ...snapshot, sha256 } : null;
}

/** Writes what a hashed candidate means, and says which count it belongs to. */
async function recordSeen(
  ctx: Context,
  seen: SeenArchive,
  sightings: ReadonlyMap<string, Sighting>,
): Promise<Outcome> {
  return inTransaction(ctx, async (tx) => {
    const row = await findArchiveByHash(tx, seen.sha256);
    if (row) {
      const isSamePath = row.path === seen.path;
      const original = sightings.get(row.path);
      // A copy is ignored for as long as the original is still where the row says.
      if (!isSamePath && matchesRow(row, original?.snapshot ?? null)) {
        await rememberCopy(tx, seen);
        return "known";
      }
      await forgetCopy(tx, seen.path);
      await updateArchiveLocation(tx, row.id, seen);
      if (row.state === "failed" && row.failure !== null) {
        // The archive is back, or was never really changed, so the reason to fail is gone.
        await retryFailedArchive(tx, row.id);
        return "queued";
      }
      await ensureJob(tx, row);
      return isSamePath ? "known" : "moved";
    }
    await forgetCopy(tx, seen.path);
    const replaceable = await findReplaceableArchive(tx, seen.path);
    if (replaceable) await replaceArchiveContent(tx, replaceable.id, seen);
    else await addArchive(tx, seen, packNameOf(seen));
    return "queued";
  });
}

/**
 * Flags extracted files that are gone and clears the flag on those that returned (AC-D2). A pack
 * that cannot be read keeps its flags, and its folder is returned. A marker that a finished import
 * could not remove is removed on the way.
 */
async function refreshMissingFiles(ctx: Context, config: Config): Promise<string[]> {
  const unreadable: string[] = [];
  const archivesByPack = Map.groupBy(await listArchives(ctx), (row) => row.pack_id);
  for (const pack of await listImportedPacks(ctx)) {
    let present: ReadonlySet<string>;
    try {
      present = await listPresentFiles(join(config.libraryRoot, pack.rootPath));
    } catch (error) {
      if (!isAccessError(error) && !isInFlux(error)) throw error;
      unreadable.push(pack.rootPath);
      continue;
    }
    for (const { id } of archivesByPack.get(pack.id) ?? []) {
      if (present.has(markerName(id))) {
        await removeMarker(join(config.libraryRoot, pack.rootPath), id);
      }
    }
    const files = await listFilePresence(ctx, pack.id);
    const gone = files.filter((file) => file.missing === 0 && !present.has(file.path));
    const returned = files.filter((file) => file.missing === 1 && present.has(file.path));
    const ids = (list: typeof files): string[] => list.map((file) => file.id);
    await recordFilePresence(ctx, pack.id, { gone: ids(gone), returned: ids(returned) });
  }
  return unreadable.sort();
}

async function listPresentFiles(folder: string): Promise<ReadonlySet<string>> {
  const present = new Set<string>();
  if (await pathExists(folder)) {
    for await (const path of walkFiles(folder)) present.add(normalizeRelPath(path));
  }
  return present;
}
