import { join } from "node:path";

import type { Config } from "../config.ts";
import { type Context, IMPORTER, withActor } from "../context.ts";
import { inTransaction } from "../db/database.ts";
import type { JobStart } from "../jobs/job-runner.ts";
import { readPackLicenseFiles } from "../licenses/pack-license-file.ts";
import { type ArchiveRow, getImportTarget, importHeldArchive } from "../query/archives.ts";
import { MAX_JOB_STARTS } from "../query/jobs.ts";
import { NO_LICENSE_FILES } from "../query/license-copies.ts";
import { listLicenseFiles } from "../query/license-evidence.ts";
import {
  enqueueSidecar,
  markSidecarApplied,
  markSidecarExported,
  markSidecarJudged,
  markSidecarRefused,
  noteSidecar,
  reportSidecar,
} from "../query/sidecars.ts";
import { applySidecar } from "../sidecar/apply.ts";
import { type Sidecar, SidecarError } from "../sidecar/schema.ts";
import { openSidecar, readSidecarFile, type SidecarFile } from "../sidecar/sidecar-file.ts";
import { claimsAuthority } from "../sidecar/trust.ts";
import { inTurns } from "../turns.ts";
import { isStillRecorded } from "./snapshot.ts";

/**
 * What a scan does about the sidecar of an archive that it knows:
 *
 * - `release` imports a held archive if its sidecar can be used, and so speaks for it (spec §5.1).
 * - `apply` queues the first sidecar of an imported pack.
 * - `list` shows a person that an applied sidecar changed, and again when it changes once more.
 * - `clear` drops what was listed, because the sidecar is gone or is the applied one again.
 * - `settle` takes the one that an export wrote right before it was killed for the applied one.
 * - `judge` finds out what one claims that an older version of Satchel applied (spec §6.4).
 */
export type SidecarAction = "release" | "apply" | "list" | "clear" | "settle" | "judge";

const INTERRUPTED = `Applying the sidecar was interrupted ${MAX_JOB_STARTS} times.`;

/** Null when there is nothing to do, which is the answer for a sidecar that did not change. */
export function chooseSidecarAction(
  row: ArchiveRow,
  sidecarPath: string | null,
  fingerprint: string | null,
): SidecarAction | null {
  if (row.state === "held") {
    if (fingerprint === row.sidecar_refused) return null;
    return fingerprint === null ? "clear" : "release";
  }
  // An import that is still to come looks for the sidecar itself.
  if (row.state !== "imported") return null;
  if (fingerprint !== null && fingerprint === row.sidecar_writing) return "settle";
  if (fingerprint !== null && fingerprint === row.sidecar_sha256) {
    if (row.sidecar_trust === "unknown") return "judge";
  }
  if (fingerprint === null || fingerprint === row.sidecar_sha256) {
    const isNoted =
      row.sidecar_path === sidecarPath && row.sidecar_pending === 0 && row.sidecar_refused === null;
    return isNoted ? null : "clear";
  }
  if (fingerprint === row.sidecar_refused) return null;
  if (row.sidecar_sha256 === null) return "apply";
  return fingerprint === row.sidecar_listed ? null : "list";
}

/** What applying a sidecar came to. An unchanged one was applied before. */
export type SidecarOutcome = "applied" | "unchanged";

/** Does it, and says whether an import was queued. */
export async function takeSidecarAction(
  ctx: Context,
  config: Config,
  archive: {
    readonly id: string;
    readonly path: string;
    readonly sidecarPath: string | null;
    readonly fingerprint: string | null;
  },
  action: SidecarAction,
): Promise<boolean> {
  // An export can have written the sidecar since the action was chosen. Each one that is on the disk
  // was announced before, so this look cannot miss it.
  const row = await getImportTarget(ctx, archive.id);
  if (chooseSidecarAction(row, archive.sidecarPath, archive.fingerprint) !== action) return false;
  if (action === "release") return releaseForSidecar(ctx, config, archive.id, archive.path);
  if (action === "judge")
    await judgeSidecar(ctx, config, archive.id, archive.path, archive.fingerprint);
  else if (action === "apply") await enqueueSidecar(ctx, archive.id);
  else if (action === "settle") {
    const { sidecarPath: path, fingerprint } = archive;
    if (path !== null && fingerprint !== null) {
      await markSidecarExported(ctx, archive.id, { path, fingerprint });
    }
  } else {
    const listed = action === "list" ? archive.fingerprint : null;
    await noteSidecar(ctx, archive.id, archive.sidecarPath, listed);
  }
  return false;
}

/** Writes down whether an applied sidecar claims what only a person can say. */
async function judgeSidecar(
  ctx: Context,
  config: Config,
  archiveId: string,
  archivePath: string,
  fingerprint: string | null,
): Promise<void> {
  const file = await readSidecarFile(config.downloadsDir, archivePath);
  // Another one by now is looked at by the next scan.
  if (file === null || file.fingerprint !== fingerprint) return;
  await markSidecarJudged(ctx, archiveId, file, (await findsClaims(file)) ? "lost" : "none");
}

async function releaseForSidecar(
  ctx: Context,
  config: Config,
  archiveId: string,
  archivePath: string,
): Promise<boolean> {
  const file = await readSidecarFile(config.downloadsDir, archivePath);
  if (file === null) return false;
  try {
    await openOrRefuse(ctx, archiveId, file);
  } catch (error) {
    // The reason is recorded, and the archive still waits for a person.
    if (error instanceof SidecarError) return false;
    throw error;
  }
  await importHeldArchive(ctx, archiveId);
  return true;
}

/**
 * Applies the sidecar of a pack that is already imported (spec §6.3). Everything is written in one
 * transaction together with the sidecar's hash, so after a crash the job either starts over or
 * finds that nothing is left to do. A sidecar that was cut off as often as a job may be started is
 * refused, so that no scan queues it again before it changes.
 *
 * The sidecar belongs to the archive beside it, so it is only applied while that one still looks
 * like the recorded archive. Otherwise the next scan finds out what is there now.
 */
export async function applyLateSidecar(
  ctx: Context,
  config: Config,
  archiveId: string,
  { attempts }: JobStart,
): Promise<SidecarOutcome> {
  const importer = withActor(ctx, IMPORTER);
  const target = await getImportTarget(importer, archiveId);
  if (target.state !== "imported") return "unchanged";
  const file = await readSidecarFile(config.downloadsDir, target.path);
  if (file === null) throw new SidecarError(`"${target.path}" has no sidecar beside it.`);
  if (file.fingerprint === target.sidecar_writing) {
    await markSidecarExported(importer, archiveId, file);
    return "unchanged";
  }
  if (file.fingerprint === target.sidecar_sha256) {
    if (target.sidecar_pending === 1) await noteSidecar(importer, archiveId, file.path, null);
    return "unchanged";
  }
  if (!(await isStillRecorded(config.downloadsDir, target))) {
    throw new SidecarError("The archive of the sidecar is gone or changed after it was scanned.");
  }
  if (attempts > MAX_JOB_STARTS) {
    await markSidecarRefused(importer, archiveId, file, INTERRUPTED);
    throw new SidecarError(INTERRUPTED);
  }
  const sidecar = await openOrRefuse(importer, archiveId, file);
  const licenseFiles = sidecar.pack.license
    ? await readPackLicenseFiles(
        join(config.libraryRoot, target.rootPath),
        await listLicenseFiles(importer, target.packId),
      )
    : NO_LICENSE_FILES;
  await inTransaction(importer, async (tx) => {
    await reportSidecar(
      tx,
      archiveId,
      await applySidecar(tx, archiveId, sidecar, config, licenseFiles),
    );
    const hasClaims = await inTurns(claimsAuthority(sidecar));
    await markSidecarApplied(tx, archiveId, file, hasClaims ? "lost" : "none");
  });
  return "applied";
}

/** One that this version cannot read may claim anything, so a person has to look at it. */
async function findsClaims(file: SidecarFile): Promise<boolean> {
  try {
    return await inTurns(claimsAuthority(await openSidecar(file)));
  } catch (error) {
    if (error instanceof SidecarError) return true;
    throw error;
  }
}

async function openOrRefuse(ctx: Context, archiveId: string, file: SidecarFile): Promise<Sidecar> {
  try {
    return await openSidecar(file);
  } catch (error) {
    if (error instanceof SidecarError) {
      await markSidecarRefused(ctx, archiveId, file, error.message);
    }
    throw error;
  }
}
