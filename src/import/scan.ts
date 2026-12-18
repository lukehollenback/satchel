import { basename, extname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { hashFile, hashFolder } from "../archive/hash.ts";
import type { Config } from "../config.ts";
import { type Context, IMPORTER, withActor } from "../context.ts";
import { inTransaction } from "../db/database.ts";
import { normalizeRelPath } from "../paths.ts";
import {
  type ArchiveRow,
  type ArchiveStats,
  addArchive,
  enqueueImport,
  findArchiveByHash,
  findReplaceableArchive,
  listArchives,
  replaceArchiveContent,
  type SeenArchive,
  updateArchiveLocation,
} from "../query/archives.ts";
import { listFilePresence, setFilesMissing } from "../query/assets.ts";
import { listImportedPacks } from "../query/packs.ts";
import { derivePackName } from "../rules/naming.ts";
import { type Candidate, discoverCandidates } from "./discover.ts";
import { findOnDisk, pathExists, walkFiles } from "./library-files.ts";
import { isSameSnapshot, isUnreadable, matchesRow, takeSnapshot } from "./snapshot.ts";

export interface ScanResult {
  /** New archives, and new content at the path of a failed or held one. */
  readonly queued: number;
  readonly known: number;
  readonly moved: number;
  /** Archives that were still changing or could not be read. The next scan tries them again. */
  readonly unsettled: readonly string[];
  readonly looseFiles: readonly string[];
}

/** A candidate as it looked when the scan first saw it. */
interface Sighting {
  readonly candidate: Candidate;
  readonly snapshot: ArchiveStats | null;
}

/**
 * Compares `downloads/` with the database and queues what is new (spec §5.1). It never changes
 * anything in `downloads/`. The caller must wake the runner afterwards.
 */
export async function scanDownloads(
  ctx: Context,
  config: Config,
  options: { readonly settleMs: number },
): Promise<ScanResult> {
  const importer = withActor(ctx, IMPORTER);
  const { downloadsDir } = config;
  const { candidates, looseFiles } = await discoverCandidates(downloadsDir);
  const look = async (candidate: Candidate): Promise<Sighting> => ({
    candidate,
    snapshot: await takeSnapshot(downloadsDir, candidate.path, candidate.kind),
  });
  const sightings: Sighting[] = [];
  for (const candidate of candidates) sightings.push(await look(candidate));

  const { changed, known, waiting } = await sortSightings(importer, sightings);
  const counts = { queued: 0, known, moved: 0 };
  const unsettled = [...waiting];

  // One wait covers the whole batch, however many archives are new.
  if (changed.length > 0) await delay(options.settleMs);
  const settled: Sighting[] = [];
  for (const sighting of changed) {
    const { snapshot } = await look(sighting.candidate);
    if (isSameSnapshot(sighting.snapshot, snapshot)) settled.push(sighting);
    else unsettled.push(sighting.candidate.path);
  }

  const byPath = new Map(sightings.map((sighting) => [sighting.candidate.path, sighting]));
  // Each archive is recorded as soon as it is hashed, so stopping a long first scan loses little.
  for (const sighting of settled) {
    const seen = await identify(downloadsDir, sighting);
    if (seen === null) unsettled.push(sighting.candidate.path);
    else counts[await recordSeen(importer, seen, byPath)] += 1;
  }

  await refreshMissingFiles(importer, config);
  return { ...counts, unsettled: unsettled.sort(), looseFiles };
}

/** Separates archives that match their row, by path, size and time, from those to look into. */
async function sortSightings(
  ctx: Context,
  sightings: readonly Sighting[],
): Promise<{
  readonly changed: readonly Sighting[];
  readonly known: number;
  readonly waiting: readonly string[];
}> {
  const rowsByPath = Map.groupBy(await listArchives(ctx), (row) => row.path);
  const changed: Sighting[] = [];
  const waiting: string[] = [];
  let known = 0;
  for (const sighting of sightings) {
    const { path, kind } = sighting.candidate;
    const rows = (rowsByPath.get(path) ?? []).filter((row) => row.kind === kind);
    const row = rows.find((candidate) => matchesRow(candidate, sighting.snapshot));
    if (row) {
      known += 1;
      await ensureJob(ctx, row);
    } else if (rows.some((candidate) => candidate.state === "queued")) {
      // Its import is about to fail, because the content is no longer what was hashed. Only then
      // can the new content take over the row, so nothing is left behind.
      waiting.push(path);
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

/** Hashes a settled candidate, or null when it changed or became unreadable meanwhile. */
async function identify(downloadsDir: string, sighting: Sighting): Promise<SeenArchive | null> {
  const { candidate, snapshot } = sighting;
  if (snapshot === null) return null;
  const full = await findOnDisk(downloadsDir, candidate.path);
  if (full === null) return null;
  let sha256: string;
  try {
    sha256 = candidate.kind === "archive" ? await hashFile(full) : (await hashFolder(full)).sha256;
  } catch (error) {
    if (isUnreadable(error)) return null;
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
): Promise<"queued" | "known" | "moved"> {
  return inTransaction(ctx, async (tx) => {
    const row = await findArchiveByHash(tx, seen.sha256);
    if (row) {
      const isSamePath = row.path === seen.path;
      const original = sightings.get(row.path);
      // A copy is ignored for as long as the original is still where the row says.
      if (!isSamePath && matchesRow(row, original?.snapshot ?? null)) return "known";
      await updateArchiveLocation(tx, row.id, seen);
      await ensureJob(tx, row);
      return isSamePath ? "known" : "moved";
    }
    const replaceable = await findReplaceableArchive(tx, seen.path);
    if (replaceable) await replaceArchiveContent(tx, replaceable.id, seen);
    else await addArchive(tx, seen, packNameOf(seen));
    return "queued";
  });
}

function packNameOf(seen: SeenArchive): string {
  const name = basename(seen.path);
  // A dot in a folder name is part of the name.
  return derivePackName(seen.kind === "archive" ? basename(name, extname(name)) : name);
}

/** Flags extracted files that are gone and clears the flag on those that returned (AC-D2). */
async function refreshMissingFiles(ctx: Context, config: Config): Promise<void> {
  for (const pack of await listImportedPacks(ctx)) {
    const folder = join(config.libraryRoot, pack.rootPath);
    const present = new Set<string>();
    if (await pathExists(folder)) {
      for await (const path of walkFiles(folder)) present.add(normalizeRelPath(path));
    }
    const files = await listFilePresence(ctx, pack.id);
    const gone = files.filter((file) => file.missing === 0 && !present.has(file.path));
    const returned = files.filter((file) => file.missing === 1 && present.has(file.path));
    await setFilesMissing(
      ctx,
      gone.map((file) => file.id),
      true,
    );
    await setFilesMissing(
      ctx,
      returned.map((file) => file.id),
      false,
    );
  }
}
