import type { Config } from "../config.ts";
import { type Context, withActor } from "../context.ts";
import { inTransaction, rehearse } from "../db/database.ts";
import { isStillRecorded } from "../import/snapshot.ts";
import { ArchiveStateError, findArchiveOfPack, getImportTarget } from "../query/archives.ts";
import { EXPORT_SENTENCES } from "../query/export-sentences.ts";
import { enqueueJob, renewQueuedJob } from "../query/jobs.ts";
import { enqueueNewLicenseCopies, enqueueVisitToNewAddress } from "../query/license-copy-jobs.ts";
import { listUses } from "../query/license-uses.ts";
import { readLicenses, readPackRecord } from "../query/pack-record.ts";
import { listPackNames } from "../query/packs.ts";
import { refreshPackSearch, refreshStates } from "../query/search-index.ts";
import {
  isWrittenByExport,
  markSidecarApplied,
  RESTORE_JOB,
  reportSidecar,
} from "../query/sidecars.ts";
import { type Restored, restoreSidecar } from "../sidecar/restore.ts";
import {
  type ConfirmedLicense,
  listChanges,
  type RestoreChange,
} from "../sidecar/restore-changes.ts";
import type { UnusedPath } from "../sidecar/restore-groups.ts";
import { isAsShown, revisionOfRestore } from "../sidecar/restore-revision.ts";
import { type Sidecar, SidecarError } from "../sidecar/schema.ts";
import { openSidecar, readSidecarFile, type SidecarFile } from "../sidecar/sidecar-file.ts";
import { inTurns } from "../turns.ts";

/** How many changes of a pack are listed. */
const MAX_CHANGES = 200;
/** How many paths and entries are named that the sidecar has in vain. */
const MAX_UNUSED = 200;

/** Why a pack cannot be restored. The message is for a person. */
export class RestoreError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "RestoreError";
  }
}

/** What a restore would do to a pack. */
export interface ForetoldRestore {
  readonly packId: string;
  readonly packName: string;
  /** The content of the sidecar and the state of the pack. Null when there is a problem. */
  readonly sidecar: string | null;
  readonly revision: string | null;
  /** The first ones, with what a person decided before everything else. */
  readonly changes: readonly RestoreChange[];
  readonly moreChanges: number;
  /** How many of all changes replace what a person decided. */
  readonly personal: number;
  /** How many other packs have a license that would change. */
  readonly otherPacks: number;
  /** Every license that would become confirmed, with all of its terms. Never cut (AC-S31). */
  readonly confirmed: readonly ConfirmedLicense[];
  /** The first paths and entries that the sidecar has in vain (AC-S32). */
  readonly leftOut: readonly UnusedPath[];
  readonly moreLeftOut: number;
  /** The sidecar was made for an archive with other content. */
  readonly isOtherArchive: boolean;
  /** Why the pack cannot be restored, or null. */
  readonly problem: string | null;
}

/** What a person saw, and wants to have restored. */
export interface ShownRestore {
  readonly packId: string;
  readonly sidecar: string;
  readonly revision: string;
}

/** What waits as a job. Its `revision` leaves out where the packs of `together` have a license. */
export interface QueuedRestore extends ShownRestore {
  /** All packs of one request, because the first ones can change a license of the others. */
  readonly together: readonly string[];
}

/**
 * Says what a restore would change, and changes nothing (spec §6.4). The restore itself finds it
 * out, in a transaction that is taken back (AC-S19).
 */
export async function foretellRestore(
  ctx: Context,
  config: Config,
  packId: string,
): Promise<ForetoldRestore> {
  const packName = (await listPackNames(ctx, [packId])).get(packId) ?? "";
  try {
    const { archiveId, file, sidecar } = await findSidecar(ctx, config, packId);
    const found = await rehearse(ctx, async (tx) => {
      const restored = await restoreSidecar(tx, archiveId, sidecar);
      const after = await readPackRecord(tx, packId);
      const licenses = await readLicenses(tx, [...restored.licenses.keys()], packId);
      const { changes, confirmed } = await inTurns(listChanges(restored, after, licenses));
      return {
        changes,
        confirmed,
        unused: restored.unused,
        isOtherArchive: restored.isOtherArchive,
        personal: changes
          .filter((change) => change.isPersonal)
          .reduce((sum, change) => sum + change.subject.count, 0),
        otherPacks: await countOtherPacks(tx, packId, [...restored.changedLicenses.keys()]),
        revision: await revisionOfRestore(restored),
      };
    });
    return {
      packId,
      packName,
      sidecar: file.fingerprint,
      revision: found.revision,
      changes: found.changes.slice(0, MAX_CHANGES),
      moreChanges: Math.max(0, found.changes.length - MAX_CHANGES),
      personal: found.personal,
      otherPacks: found.otherPacks,
      confirmed: found.confirmed,
      leftOut: found.unused.slice(0, MAX_UNUSED),
      moreLeftOut: Math.max(0, found.unused.length - MAX_UNUSED),
      isOtherArchive: found.isOtherArchive,
      problem: null,
    };
  } catch (error) {
    const problem = problemOf(error);
    if (problem === null) throw error;
    return {
      packId,
      packName,
      sidecar: null,
      revision: null,
      changes: [],
      moreChanges: 0,
      personal: 0,
      otherPacks: 0,
      confirmed: [],
      leftOut: [],
      moreLeftOut: 0,
      isOtherArchive: false,
      problem,
    };
  }
}

/** The sentence for something that a person can do something about, or null for a fault. */
function problemOf(error: unknown): string | null {
  const isKnown =
    error instanceof RestoreError ||
    error instanceof SidecarError ||
    error instanceof ArchiveStateError;
  return isKnown ? error.message : null;
}

async function countOtherPacks(
  ctx: Context,
  packId: string,
  licenseIds: readonly string[],
): Promise<number> {
  const others = new Set<string>();
  for (const id of licenseIds) {
    for (const use of await listUses(ctx, id)) if (use.packId !== packId) others.add(use.packId);
  }
  return others.size;
}

interface FoundSidecar {
  readonly archiveId: string;
  readonly file: SidecarFile;
  readonly sidecar: Sidecar;
}

/** The sidecar on the disk, if the archive beside it is the one of the pack. */
async function findSidecar(
  ctx: Context,
  { downloadsDir }: Config,
  packId: string,
): Promise<FoundSidecar> {
  const archive = await findArchiveOfPack(ctx, packId);
  if (!(await isStillRecorded(downloadsDir, archive)))
    throw new RestoreError(EXPORT_SENTENCES.gone);
  const file = await readSidecarFile(downloadsDir, archive.path);
  if (file === null) throw new RestoreError("There is no sidecar beside its archive.");
  return { archiveId: archive.id, file, sidecar: await openSidecar(file) };
}

export interface RequestedRestores {
  readonly queued: number;
  /** The packs that are not what was shown any more, and are left as they are (AC-S20). */
  readonly changed: readonly { readonly packId: string; readonly packName: string }[];
}

/**
 * Queues the restore of each pack that is still as it was shown. Each is a job of its own, so that
 * one that fails leaves the others. The caller must wake the runner.
 */
export async function requestRestore(
  ctx: Context,
  config: Config,
  shown: readonly ShownRestore[],
): Promise<RequestedRestores> {
  const changed: RequestedRestores["changed"][number][] = [];
  let ready: readonly ReadyRestore[] = [];
  let wanted = shown;
  let isAll = false;
  // All are looked at before the first one is queued, because that one can change a license. After
  // one is left, the others are looked at again, because it is not restored with them (AC-S30).
  while (!isAll) {
    const together = wanted.map((request) => request.packId);
    const found: ReadyRestore[] = [];
    for (const request of wanted) {
      const one = await findReady(ctx, config, request, together);
      if (one !== null) {
        found.push(one);
        continue;
      }
      const { packId } = request;
      const packName = (await listPackNames(ctx, [packId])).get(packId) ?? "";
      changed.push({ packId, packName });
    }
    isAll = found.length === wanted.length;
    ready = found;
    wanted = found.map(({ request }) => request);
  }
  await inTransaction(ctx, async (tx) => {
    for (const { queued, archiveId } of ready) {
      // The commands that run jobs tell whose restore it was by the archive.
      const payload = { ...queued, archiveId, person: ctx.actor.name };
      const id = await enqueueJob(tx, RESTORE_JOB, payload, `${RESTORE_JOB}:${archiveId}`);
      // It can wait there since an earlier request, for what was shown then.
      await renewQueuedJob(tx, id, payload);
    }
  });
  return { queued: ready.length, changed };
}

interface ReadyRestore {
  readonly archiveId: string;
  /** With the revision that the person was shown. */
  readonly request: ShownRestore;
  readonly queued: QueuedRestore;
}

/** Null when the pack is not what was shown any more. */
async function findReady(
  ctx: Context,
  config: Config,
  request: ShownRestore,
  together: readonly string[],
): Promise<ReadyRestore | null> {
  const { id: archiveId } = await findArchiveOfPack(ctx, request.packId);
  try {
    const found = await findShown(ctx, config, request);
    const revision = await rehearse(ctx, async (tx) => {
      const restored = await restoreShown(tx, found, { ...request, together: [] });
      return revisionOfRestore(restored, together);
    });
    return { archiveId, request, queued: { ...request, revision, together } };
  } catch (error) {
    if (problemOf(error) === null) throw error;
    return null;
  }
}

const CHANGED = "The pack or its sidecar changed after the restore was shown. Look at it again.";

async function findShown(
  ctx: Context,
  config: Config,
  { packId, sidecar }: ShownRestore,
): Promise<FoundSidecar> {
  const found = await findSidecar(ctx, config, packId);
  if (found.file.fingerprint !== sidecar) throw new RestoreError(CHANGED);
  return found;
}

/** Restores a pack in the transaction of the caller, or fails when it is not what was shown. */
async function restoreShown(
  tx: Context,
  { archiveId, sidecar }: FoundSidecar,
  { revision, together }: Pick<QueuedRestore, "revision" | "together">,
): Promise<Restored> {
  const restored = await restoreSidecar(tx, archiveId, sidecar);
  if (!(await isAsShown(revision, restored, together))) throw new RestoreError(CHANGED);
  return restored;
}

/**
 * Does what a person asked for, as that person, in one transaction. A job whose process ended after
 * that starts again and finds nothing left to do (AC-S39).
 */
export async function restorePack(
  ctx: Context,
  config: Config,
  request: QueuedRestore,
  person: string,
): Promise<void> {
  const asPerson = withActor(ctx, { source: "human", name: person });
  try {
    await restoreAs(asPerson, config, request);
  } catch (error) {
    if (error instanceof RestoreError && (await isRestored(asPerson, config, request))) return;
    throw error;
  }
}

async function restoreAs(ctx: Context, config: Config, request: QueuedRestore): Promise<void> {
  const found = await findShown(ctx, config, request);
  const { archiveId, file } = found;
  await inTransaction(ctx, async (tx) => {
    const isOwn = isWrittenByExport(await getImportTarget(tx, archiveId), file.fingerprint);
    const { packId, loweredPacks, changedLicenses } = await restoreShown(tx, found, request);
    await markSidecarApplied(tx, archiveId, file, isOwn ? "written" : "settled");
    // The person was shown what fits nothing, so the list of an earlier import is over (AC-S32).
    await reportSidecar(tx, archiveId, null);
    await enqueueNewLicenseCopies(tx, { packId }, config);
    for (const [id, { hasNewAddress }] of changedLicenses) {
      if (hasNewAddress) await enqueueVisitToNewAddress(tx, id, config);
    }
    await refreshPackSearch(tx, packId);
    await refreshStates(tx, loweredPacks);
    await tx.events.record(tx, {
      type: "sidecar.restored",
      entity: "pack",
      entityId: packId,
      payload: { archiveId, sidecar: file.fingerprint, loweredPacks },
    });
  });
}

/** Whether this sidecar was restored and nothing is left of it to do. */
async function isRestored(
  ctx: Context,
  config: Config,
  { packId, sidecar }: ShownRestore,
): Promise<boolean> {
  const { id } = await findArchiveOfPack(ctx, packId);
  const { sidecar_sha256, sidecar_trust } = await getImportTarget(ctx, id);
  const isTaken = sidecar_trust === "settled" || sidecar_trust === "written";
  if (!isTaken || sidecar_sha256 !== sidecar) return false;
  const foretold = await foretellRestore(ctx, config, packId);
  return foretold.sidecar === sidecar && foretold.changes.length === 0;
}
