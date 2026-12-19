import { link, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";

import type { Config } from "../config.ts";
import type { Context } from "../context.ts";
import { inSnapshot } from "../db/database.ts";
import { flushFiles, flushFolders } from "../import/flush.ts";
import { isStillRecorded } from "../import/snapshot.ts";
import { findOnDisk, pathExists } from "../library-files.ts";
import { SIDECAR_SUFFIX } from "../paths.ts";
import { packNameOf } from "../plan-assets.ts";
import { getImportTarget, type ImportTarget } from "../query/archives.ts";
import { type PackRecord, readPackRecord } from "../query/pack-record.ts";
import { listPackFiles, type PackFile } from "../query/regroup.ts";
import { areClaimsDismissed, type ExportOutcome } from "../query/sidecar-exports.ts";
import { announceSidecar, markSidecarExported } from "../query/sidecars.ts";
import { buildSidecar } from "../sidecar/build.ts";
import { isForOtherArchive } from "../sidecar/references.ts";
import { planGroups } from "../sidecar/restore-groups.ts";
import { isSameContent, readSidecarText, type Sidecar, SidecarError } from "../sidecar/schema.ts";
import {
  fingerprintOf,
  MAX_SIDECAR_BYTES,
  openSidecar,
  readSidecarFile,
  type SidecarFile,
} from "../sidecar/sidecar-file.ts";
import { claimsAuthority } from "../sidecar/trust.ts";
import { inTurns, Turns } from "../turns.ts";

/** Why a pack is left out of an export. The message is for a person. */
class LeftOutError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "LeftOutError";
  }
}

/** How often a pack is looked at again because it changed while it was exported. */
const MAX_LOOKS = 3;

/**
 * Writes the sidecar of a pack beside its archive (spec §6.5). Whatever stands in the way leaves
 * the old sidecar whole, and is the reason in the answer (AC-S17).
 */
export async function exportSidecar(
  ctx: Context,
  config: Config,
  archiveId: string,
): Promise<ExportOutcome> {
  try {
    for (let looks = 0; looks < MAX_LOOKS; looks += 1) {
      const outcome = await tryExport(ctx, config, archiveId);
      if (outcome !== "changed") return { is: outcome };
    }
    throw new LeftOutError("The pack changed while it was exported. Export again.");
  } catch (error) {
    return { is: "left_out", reason: explain(error) };
  }
}

async function tryExport(
  ctx: Context,
  config: Config,
  archiveId: string,
): Promise<"written" | "unchanged" | "changed"> {
  const { downloadsDir } = config;
  const first = await getImportTarget(ctx, archiveId);
  // A killed export can have left a hidden file, where the archive was then or where it is now.
  if (first.sidecar_hidden) await rm(join(downloadsDir, first.sidecar_hidden), { force: true });
  const place = await findPlace(downloadsDir, first);
  await rm(place.hidden, { force: true });
  // Everything that the sidecar says is read in one snapshot. What changes after that is as if it
  // had changed after the export.
  const { target, pack, files } = await inSnapshot(ctx, async (tx) => {
    const target = await getImportTarget(tx, archiveId);
    assertSettled(target);
    const pack = await readPackRecord(tx, target.packId);
    return { target, pack, files: await listPackFiles(tx, target.packId) };
  });
  if (target.path !== first.path) return "changed";
  const replaced = await findReplaceable(ctx, config, target, pack, files);

  const bytes = await serialize(target, pack, files);
  const file = { path: `${target.path}${SIDECAR_SUFFIX}`, fingerprint: fingerprintOf(bytes) };
  if (replaced === file.fingerprint) {
    if (target.sidecar_trust !== "settled" || target.sidecar_writing !== null) {
      await markSidecarExported(ctx, archiveId, file);
    }
    return "unchanged";
  }
  // Before anything is there, so that nothing of a killed export is ever unknown.
  await announceSidecar(ctx, archiveId, { ...file, hidden: relative(downloadsDir, place.hidden) });
  try {
    await writeFile(place.hidden, bytes, { flag: "wx" });
    await flushFiles([place.hidden]);
    // Looked at again right before the file is replaced, because all of this can take long.
    const now = await getImportTarget(ctx, archiveId);
    if (!isSameSidecar(now, target)) return "changed";
    if (!(await isStillRecorded(downloadsDir, now))) throw new LeftOutError(GONE);
    const current = await readSidecarFile(downloadsDir, now.path);
    if ((current?.fingerprint ?? null) !== replaced) return "changed";
    if (replaced !== null) await rename(place.hidden, place.sidecar);
    else if (!(await giveFreeName(place.hidden, place.sidecar))) return "changed";
  } finally {
    await rm(place.hidden, { force: true });
  }
  await flushFolders([dirname(place.sidecar)]);
  await markSidecarExported(ctx, archiveId, file);
  return "written";
}

/** Gives a file a name that nothing has yet. False when something has it. */
async function giveFreeName(from: string, to: string): Promise<boolean> {
  try {
    // Unlike a rename, a link never replaces what has the name already.
    await link(from, to);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    // Not every disk has hard links, and systems say so in many ways. If it is something else, the
    // rename fails too and says what.
  }
  if (await pathExists(to)) return false;
  await rename(from, to);
  return true;
}

/** Refuses while a person has to decide about the sidecar that a scan saw (AC-S17). */
function assertSettled(target: ImportTarget): void {
  if (target.state !== "imported") throw new LeftOutError("The pack is not imported.");
  if (target.sidecar_refused !== null) throw new LeftOutError(UNUSABLE);
  if (target.sidecar_pending === 1) throw new LeftOutError(UNREAD);
}

const UNUSABLE = "Its sidecar cannot be used. Correct or remove it.";
const UNREAD = "Its sidecar changed and was not applied. Apply or remove it.";
const CLAIMS =
  "Its sidecar claims what only a person can say. Restore it, or dismiss the notice about it.";
const IN_VAIN =
  "Its sidecar says something that fits nothing in the pack. Restore it, or correct or remove it.";

/** The reason for a pack whose archive is not what it was. */
export const GONE = "Its archive is not in the downloads folder any more, or was changed there.";

const isSameSidecar = (now: ImportTarget, before: ImportTarget): boolean =>
  now.path === before.path &&
  now.sidecar_sha256 === before.sidecar_sha256 &&
  now.sidecar_trust === before.sidecar_trust &&
  now.sidecar_claims_at === before.sidecar_claims_at &&
  now.sidecar_refused === before.sidecar_refused &&
  now.sidecar_pending === before.sidecar_pending;

/**
 * The fingerprint of the sidecar that may be replaced, or null when there is none. The file itself
 * decides, because what a scan wrote down about it can be older. It refuses one that nobody took
 * over, and one that says what would be lost without a word (AC-S27, AC-S32, AC-S33).
 */
async function findReplaceable(
  ctx: Context,
  { downloadsDir }: Config,
  target: ImportTarget,
  pack: PackRecord,
  files: readonly PackFile[],
): Promise<string | null> {
  if (!(await isStillRecorded(downloadsDir, target))) throw new LeftOutError(GONE);
  const current = await readSidecarFile(downloadsDir, target.path);
  if (current === null) return null;
  const { fingerprint } = current;
  if (fingerprint === target.sidecar_writing) return fingerprint;
  if (fingerprint !== target.sidecar_sha256) throw new LeftOutError(UNREAD);
  if (target.sidecar_trust === "settled") return fingerprint;

  const sidecar = await openApplied(current);
  if (await inTurns(claimsAuthority(sidecar))) {
    const { sidecar_claims_at: claimedAt } = target;
    const isDismissed = claimedAt !== null && (await areClaimsDismissed(ctx, claimedAt));
    if (!isDismissed) throw new LeftOutError(CLAIMS);
  }
  const { unused } = await inTurns(planGroups(sidecar, pack, files, packNameOf(target)));
  if (unused.length > 0 || isForOtherArchive(sidecar, target)) throw new LeftOutError(IN_VAIN);
  return fingerprint;
}

/** An older version can have applied what this one refuses. */
async function openApplied(file: SidecarFile): Promise<Sidecar> {
  try {
    return await openSidecar(file);
  } catch (cause) {
    if (cause instanceof SidecarError) throw new LeftOutError(UNUSABLE, { cause });
    throw cause;
  }
}

/** Where the sidecar goes, and where it is until it is whole. */
async function findPlace(downloadsDir: string, { id, path }: ImportTarget) {
  const archive = await findOnDisk(downloadsDir, path);
  if (archive === null) throw new LeftOutError(GONE);
  const folder = dirname(archive);
  // A disk can hold the name in another form than the stored one, and the sidecar is named alike.
  const known = await findOnDisk(downloadsDir, `${path}${SIDECAR_SUFFIX}`);
  return {
    sidecar: known ?? join(folder, `${basename(archive)}${SIDECAR_SUFFIX}`),
    hidden: join(folder, `.satchel-export-${id}`),
  };
}

/** The content of the file. It is read back first, because a backup nobody can read is none. */
export async function serialize(
  target: Pick<ImportTarget, "path" | "kind" | "sha256">,
  pack: PackRecord,
  files: readonly PackFile[],
): Promise<Buffer> {
  const { path, sha256 } = target;
  const archive = { name: basename(path), sha256, packName: packNameOf(target) };
  const turns = new Turns();
  const content = await inTurns(buildSidecar(archive, pack, files));
  await turns.pass();
  const text = JSON.stringify(content);
  await turns.pass();
  const bytes = Buffer.from(text);
  if (bytes.length > MAX_SIDECAR_BYTES) {
    throw new LeftOutError("Its sidecar would be larger than 32 MiB.");
  }
  const read = await inTurns(readSidecarText(bytes.toString()));
  if (!(await inTurns(isSameContent(read, content)))) {
    throw new LeftOutError("Its sidecar would be read as something else than was written.");
  }
  return bytes;
}

const DISK_REASONS: Readonly<Record<string, string>> = {
  ENOSPC: "The disk is full.",
  EDQUOT: "The disk is full.",
  EACCES: "Satchel may not write beside its archive, or another program uses the sidecar.",
  EPERM: "Satchel may not write beside its archive, or another program uses the sidecar.",
  EBUSY: "Another program uses its sidecar. Export again.",
  EROFS: "The downloads folder cannot be written to.",
};

function explain(error: unknown): string {
  if (error instanceof LeftOutError) return error.message;
  if (error instanceof SidecarError) return `Its sidecar would not be valid. ${error.message}`;
  const { code } = error as NodeJS.ErrnoException;
  return DISK_REASONS[code ?? ""] ?? (error instanceof Error ? error.message : String(error));
}
