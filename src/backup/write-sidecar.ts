import { copyFile, link, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";

import type { Config } from "../config.ts";
import type { Context } from "../context.ts";
import { inSnapshot } from "../db/database.ts";
import { flushFiles, flushFolders } from "../import/flush.ts";
import { isStillRecorded } from "../import/snapshot.ts";
import { findOnDisk, isNotFound, pathExists } from "../library-files.ts";
import { originalOf, SIDECAR_SUFFIX } from "../paths.ts";
import { packNameOf } from "../plan-assets.ts";
import { getImportTarget, type ImportTarget } from "../query/archives.ts";
import { type PackRecord, readPackRecord } from "../query/pack-record.ts";
import { listPackFiles, type PackFile } from "../query/regroup.ts";
import { areClaimsDismissed, type ExportOutcome } from "../query/sidecar-exports.ts";
import { announceSidecar, isWrittenByExport, markSidecarExported } from "../query/sidecars.ts";
import { buildSidecar } from "../sidecar/build.ts";
import { isSameContent, readSidecarText, SidecarError } from "../sidecar/schema.ts";
import {
  fingerprintAt,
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
      if (outcome !== "changed") return outcome;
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
): Promise<ExportOutcome | "changed"> {
  const { downloadsDir } = config;
  const first = await getImportTarget(ctx, archiveId);
  // A killed export can have left hidden files, where the archive was then or where it is now.
  const left = first.sidecar_hidden ? hiddenFiles(join(downloadsDir, first.sidecar_hidden)) : null;
  if (left !== null) await removeUnfinished(left);
  const place = await findPlace(downloadsDir, first);
  if (left !== null) {
    // Both, because a folder that was renamed since took the hidden file along.
    for (const old of [left.old, place.old]) {
      await settleReplaced(old, place.sidecar, first.sidecar_replaced);
    }
  }
  await removeUnfinished(place);
  // Everything that the sidecar says is read in one snapshot. What changes after that is as if it
  // had changed after the export.
  const { target, pack, files } = await inSnapshot(ctx, async (tx) => {
    const target = await getImportTarget(tx, archiveId);
    assertSettled(target);
    const pack = await readPackRecord(tx, target.packId);
    return { target, pack, files: await listPackFiles(tx, target.packId) };
  });
  if (target.path !== first.path) return "changed";
  const replaced = await findReplaceable(ctx, config, target);

  const bytes = await serialize(target, pack, files);
  const file = { path: `${target.path}${SIDECAR_SUFFIX}`, fingerprint: fingerprintOf(bytes) };
  if (replaced?.fingerprint === file.fingerprint) {
    if (target.sidecar_trust !== "written" || target.sidecar_writing !== null) {
      await markSidecarExported(ctx, archiveId, file);
    }
    return { is: "unchanged" };
  }
  // Before anything is there, so that nothing of a killed export is ever unknown.
  await announceSidecar(ctx, archiveId, {
    fingerprint: file.fingerprint,
    hidden: relative(downloadsDir, place.hidden),
    replaced: replaced?.fingerprint ?? null,
  });
  let hasOriginal = false;
  try {
    await writeFile(place.hidden, bytes, { flag: "wx" });
    await flushFiles([place.hidden]);
    // Looked at again right before the file is replaced, because all of this can take long.
    const now = await getImportTarget(ctx, archiveId);
    if (!isSameSidecar(now, target)) return "changed";
    if (!(await isStillRecorded(downloadsDir, now))) throw new LeftOutError(GONE);
    if (replaced === null) {
      const current = await readSidecarFile(downloadsDir, now.path);
      if (current !== null || !(await giveFreeName(place.hidden, place.sidecar))) return "changed";
    } else {
      const outcome = await replaceSidecar(place, replaced, file.fingerprint);
      if (outcome === "changed") return "changed";
      hasOriginal = outcome === "kept";
    }
  } finally {
    await removeUnfinished(place);
  }
  await flushFolders([dirname(place.sidecar)]);
  await markSidecarExported(ctx, archiveId, file);
  return { is: "written", hasOriginal };
}

/** A sidecar that may be replaced. */
interface Replaced {
  readonly fingerprint: string;
  /** An export wrote it, so nothing that a person wrote goes away with it. */
  readonly isOwn: boolean;
}

/**
 * Puts the new sidecar in the place of the old one, which gets a second name before that (AC-S38).
 * What somebody writes into the old file meanwhile is still there under that name, and is put back
 * (AC-S17).
 */
async function replaceSidecar(
  { sidecar, hidden, old, copy }: Place,
  { fingerprint, isOwn }: Replaced,
  written: string,
): Promise<"replaced" | "kept" | "changed"> {
  const original = isOwn ? null : await findOriginal(sidecar, fingerprint);
  let second: string | null = original ?? old;
  try {
    await link(sidecar, second);
  } catch (error) {
    if (isNotFound(error) || (error as NodeJS.ErrnoException).code === "EEXIST") return "changed";
    // Without hard links an original is a copy, and the old file has no second name.
    second = original;
    if (original !== null) {
      await copyFile(sidecar, copy);
      await flushFiles([copy]);
      if (!(await giveFreeName(copy, original))) return "changed";
    }
  }

  let isReplaced = false;
  try {
    if (original !== null) await flushFolders([dirname(original)]);
    const isSame = async (path: string) => (await fingerprintAt(path)) === fingerprint;
    if ((second === null || (await isSame(second))) && (await isSame(sidecar))) {
      await rename(hidden, sidecar);
      isReplaced = true;
    }
  } finally {
    // Whatever is there now is under the first name.
    if (!isReplaced && second !== null) await rm(second, { force: true });
  }
  if (!isReplaced) return "changed";

  const now = second === null ? null : await fingerprintAt(second);
  if (second !== null && now !== null && now !== fingerprint) {
    if ((await fingerprintAt(sidecar)) === written) await rename(second, sidecar);
    // Another save went over the new file already, so both of them stay.
    else if (second === old) await settleReplaced(old, sidecar, null);
    return "changed";
  }
  if (second === old) await rm(old, { force: true });
  return original === null ? "replaced" : "kept";
}

/** The next free name for an original, or null when one with this content is there (AC-S38). */
async function findOriginal(sidecar: string, fingerprint: string): Promise<string | null> {
  for (let number = 1; ; number += 1) {
    const path = originalOf(sidecar, number);
    const present = await fingerprintAt(path);
    if (present === null) return path;
    if (present === fingerprint) return null;
  }
}

/**
 * Removes the hidden name that a replaced sidecar had. When somebody wrote into that file after the
 * export looked at it and no other file has that content, it is kept as an original.
 */
async function settleReplaced(
  old: string,
  sidecar: string,
  replaced: string | null,
): Promise<void> {
  const fingerprint = await fingerprintAt(old);
  if (fingerprint === null) return;
  const isKnown = fingerprint === replaced || fingerprint === (await fingerprintAt(sidecar));
  const original = isKnown ? null : await findOriginal(sidecar, fingerprint);
  if (original === null) await rm(old, { force: true });
  else await rename(old, original);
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
 * The sidecar that may be replaced, or null when there is none. The file itself decides, because
 * what a scan wrote down about it can be older. It refuses one that nobody took over, and one whose
 * claims nobody has decided about (AC-S27, AC-S33).
 */
async function findReplaceable(
  ctx: Context,
  { downloadsDir }: Config,
  target: ImportTarget,
): Promise<Replaced | null> {
  if (!(await isStillRecorded(downloadsDir, target))) throw new LeftOutError(GONE);
  const current = await readSidecarFile(downloadsDir, target.path);
  if (current === null) return null;
  const { fingerprint } = current;
  if (isWrittenByExport(target, fingerprint)) return { fingerprint, isOwn: true };
  if (fingerprint !== target.sidecar_sha256) throw new LeftOutError(UNREAD);
  if (target.sidecar_trust !== "settled" && (await hasClaims(current))) {
    const { sidecar_claims_at: claimedAt } = target;
    const isDismissed = claimedAt !== null && (await areClaimsDismissed(ctx, claimedAt));
    if (!isDismissed) throw new LeftOutError(CLAIMS);
  }
  return { fingerprint, isOwn: false };
}

async function hasClaims(file: SidecarFile): Promise<boolean> {
  try {
    return await inTurns(claimsAuthority(await openSidecar(file)));
  } catch (cause) {
    // An older version can have applied what this one refuses.
    if (cause instanceof SidecarError) throw new LeftOutError(UNUSABLE, { cause });
    throw cause;
  }
}

/** Names beside an archive that no scan looks at. Only the first one is written down. */
const hiddenFiles = (hidden: string) => ({
  /** Where the new sidecar is until it is whole. */
  hidden,
  /** The second name of the old one, when that is no original. */
  old: `${hidden}-old`,
  /** Where the copy of an original is until it is whole. */
  copy: `${hidden}-copy`,
});

/** The names that an export uses beside an archive, as full paths. */
interface Place extends ReturnType<typeof hiddenFiles> {
  readonly sidecar: string;
}

async function removeUnfinished({ hidden, copy }: ReturnType<typeof hiddenFiles>): Promise<void> {
  for (const path of [hidden, copy]) await rm(path, { force: true });
}

async function findPlace(downloadsDir: string, { id, path }: ImportTarget): Promise<Place> {
  const archive = await findOnDisk(downloadsDir, path);
  if (archive === null) throw new LeftOutError(GONE);
  const folder = dirname(archive);
  // A disk can hold the name in another form than the stored one, and the sidecar is named alike.
  const known = await findOnDisk(downloadsDir, `${path}${SIDECAR_SUFFIX}`);
  return {
    sidecar: known ?? join(folder, `${basename(archive)}${SIDECAR_SUFFIX}`),
    ...hiddenFiles(join(folder, `.satchel-export-${id}`)),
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
  ENAMETOOLONG: "The name of its archive is too long for another file beside it.",
};

function explain(error: unknown): string {
  if (error instanceof LeftOutError) return error.message;
  if (error instanceof SidecarError) return `Its sidecar would not be valid. ${error.message}`;
  const { code } = error as NodeJS.ErrnoException;
  return DISK_REASONS[code ?? ""] ?? (error instanceof Error ? error.message : String(error));
}
