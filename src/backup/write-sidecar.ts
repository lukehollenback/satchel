import { rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import type { Config } from "../config.ts";
import type { Context } from "../context.ts";
import { inSnapshot } from "../db/database.ts";
import { flushFiles, flushFolders } from "../import/flush.ts";
import { isStillRecorded } from "../import/snapshot.ts";
import { findOnDisk } from "../library-files.ts";
import { SIDECAR_SUFFIX } from "../paths.ts";
import { packNameOf } from "../plan-assets.ts";
import { getImportTarget, type ImportTarget } from "../query/archives.ts";
import { type PackRecord, readPackRecord } from "../query/pack-record.ts";
import { listPackFiles, type PackFile } from "../query/regroup.ts";
import { areClaimsDismissed, type ExportOutcome } from "../query/sidecar-exports.ts";
import { announceSidecar, markSidecarExported } from "../query/sidecars.ts";
import { buildSidecar } from "../sidecar/build.ts";
import { parseSidecar, SidecarError } from "../sidecar/schema.ts";
import { fingerprintOf, MAX_SIDECAR_BYTES, readSidecarFile } from "../sidecar/sidecar-file.ts";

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
  const { path } = await getImportTarget(ctx, archiveId);
  const place = await findPlace(config.downloadsDir, archiveId, path);
  // A killed export can have left it behind.
  await rm(place.hidden, { force: true });
  const { target, pack, files } = await inSnapshot(ctx, async (tx) => {
    const target = await getImportTarget(tx, archiveId);
    await assertReplaceable(tx, target);
    const pack = await readPackRecord(tx, target.packId);
    return { target, pack, files: await listPackFiles(tx, target.packId) };
  });
  if (target.path !== path) return "changed";
  await assertKnownOnDisk(config, target);

  const bytes = serialize(target, pack, files);
  const file = { path: `${target.path}${SIDECAR_SUFFIX}`, fingerprint: fingerprintOf(bytes) };
  const current = await readSidecarFile(config.downloadsDir, target.path);
  if (current?.fingerprint === file.fingerprint) {
    if (file.fingerprint !== target.sidecar_sha256 || target.sidecar_writing !== null) {
      await markSidecarExported(ctx, archiveId, file);
    }
    return "unchanged";
  }
  try {
    await writeFile(place.hidden, bytes, { flag: "wx" });
    await flushFiles([place.hidden]);
    await announceSidecar(ctx, archiveId, file.fingerprint);
    // Looked at again right before the file is replaced, because writing can take long.
    const now = await getImportTarget(ctx, archiveId);
    if (!isSameSidecar(now, target)) return "changed";
    await assertKnownOnDisk(config, now);
    await rename(place.hidden, place.sidecar);
  } finally {
    await rm(place.hidden, { force: true });
  }
  await flushFolders([dirname(place.sidecar)]);
  await markSidecarExported(ctx, archiveId, file);
  return "written";
}

/** Refuses when the sidecar says something that nobody took over (AC-S17, AC-S27). */
async function assertReplaceable(ctx: Context, target: ImportTarget): Promise<void> {
  if (target.state !== "imported") throw new LeftOutError("The pack is not imported.");
  if (target.sidecar_refused !== null) {
    throw new LeftOutError("Its sidecar cannot be used. Correct or remove it.");
  }
  if (target.sidecar_pending === 1) throw new LeftOutError(UNREAD);
  const { sidecar_path: path, sidecar_claims_at: claimedAt } = target;
  if (path !== null && claimedAt !== null && !(await areClaimsDismissed(ctx, claimedAt))) {
    throw new LeftOutError(
      "Its sidecar claims what only a person can say. Restore it, or dismiss the notice about it.",
    );
  }
}

const UNREAD = "Its sidecar changed and was not applied. Apply or remove it.";

const isSameSidecar = (now: ImportTarget, before: ImportTarget): boolean =>
  now.path === before.path &&
  now.sidecar_sha256 === before.sidecar_sha256 &&
  now.sidecar_claims_at === before.sidecar_claims_at &&
  now.sidecar_refused === before.sidecar_refused &&
  now.sidecar_pending === before.sidecar_pending;

/** Refuses unless the archive is as it was recorded, and its sidecar is one that Satchel knows. */
async function assertKnownOnDisk({ downloadsDir }: Config, target: ImportTarget): Promise<void> {
  if (!(await isStillRecorded(downloadsDir, target))) throw new LeftOutError(GONE);
  const current = await readSidecarFile(downloadsDir, target.path);
  if (current === null) return;
  const { fingerprint } = current;
  const isKnown = fingerprint === target.sidecar_sha256 || fingerprint === target.sidecar_writing;
  if (!isKnown) throw new LeftOutError(UNREAD);
}

/** The reason for a pack whose archive is not what it was. */
export const GONE = "Its archive is not in the downloads folder any more, or was changed there.";

/** Where the sidecar goes, and where it is until it is whole. */
async function findPlace(downloadsDir: string, id: string, path: string) {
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
export function serialize(
  target: Pick<ImportTarget, "path" | "kind" | "sha256">,
  pack: PackRecord,
  files: readonly PackFile[],
): Buffer {
  const { path, sha256 } = target;
  const archive = { name: basename(path), sha256, packName: packNameOf(target) };
  const content = buildSidecar(archive, pack, files);
  const bytes = Buffer.from(JSON.stringify(content));
  if (bytes.length > MAX_SIDECAR_BYTES) {
    throw new LeftOutError("Its sidecar would be larger than 32 MiB.");
  }
  if (!isDeepStrictEqual(parseSidecar(bytes.toString()), content)) {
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
