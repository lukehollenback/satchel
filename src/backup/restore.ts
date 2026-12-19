import type { Config } from "../config.ts";
import { type Context, withActor } from "../context.ts";
import { inTransaction, rehearse } from "../db/database.ts";
import { isStillRecorded } from "../import/snapshot.ts";
import { ArchiveStateError, findArchiveOfPack } from "../query/archives.ts";
import { enqueueJob, renewQueuedJob } from "../query/jobs.ts";
import { enqueueNewLicenseCopies } from "../query/license-copy-jobs.ts";
import { listUses } from "../query/license-uses.ts";
import { readLicenses, readPackRecord } from "../query/pack-record.ts";
import { listPackNames } from "../query/packs.ts";
import { refreshLicenseStates, refreshPackSearch } from "../query/search-index.ts";
import { markSidecarApplied, RESTORE_JOB } from "../query/sidecars.ts";
import { type Restored, restoreSidecar } from "../sidecar/restore.ts";
import { listChanges, type RestoreChange } from "../sidecar/restore-changes.ts";
import { isAsShown, revisionOfRestore } from "../sidecar/restore-revision.ts";
import { type Sidecar, SidecarError } from "../sidecar/schema.ts";
import { openSidecar, readSidecarFile, type SidecarFile } from "../sidecar/sidecar-file.ts";
import { GONE } from "./write-sidecar.ts";

/** How many changes of a pack are listed. */
const MAX_CHANGES = 200;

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
  /** Why the pack cannot be restored, or null. */
  readonly problem: string | null;
}

/** What a person saw, and wants to have restored. */
export interface ShownRestore {
  readonly packId: string;
  readonly sidecar: string;
  readonly revision: string;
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
    const { changes, personal, otherPacks, revision } = await rehearse(ctx, async (tx) => {
      const restored = await restoreSidecar(tx, archiveId, sidecar);
      const after = await readPackRecord(tx, packId);
      const licenses = await readLicenses(tx, [...restored.licenses.keys()], packId);
      const changes = listChanges(restored, after, licenses);
      return {
        changes,
        personal: changes
          .filter((change) => change.isPersonal)
          .reduce((sum, change) => sum + change.subject.count, 0),
        otherPacks: await countOtherPacks(tx, packId, [...restored.changedLicenses.keys()]),
        revision: revisionOfRestore(restored),
      };
    });
    return {
      packId,
      packName,
      sidecar: file.fingerprint,
      revision,
      changes: changes.slice(0, MAX_CHANGES),
      moreChanges: Math.max(0, changes.length - MAX_CHANGES),
      personal,
      otherPacks,
      problem: null,
    };
  } catch (error) {
    const problem = problemOf(error);
    if (problem === null) throw error;
    const nothing = { sidecar: null, revision: null, changes: [], moreChanges: 0 };
    return { packId, packName, ...nothing, personal: 0, otherPacks: 0, problem };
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
  if (!(await isStillRecorded(downloadsDir, archive))) throw new RestoreError(GONE);
  const file = await readSidecarFile(downloadsDir, archive.path);
  if (file === null) throw new RestoreError("There is no sidecar beside its archive.");
  return { archiveId: archive.id, file, sidecar: openSidecar(file) };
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
  const ready: (ShownRestore & { readonly archiveId: string })[] = [];
  // All are looked at before the first one is queued, because that one can change a license.
  for (const request of shown) {
    const { packId } = request;
    const { id } = await findArchiveOfPack(ctx, packId);
    try {
      const found = await findShown(ctx, config, request);
      await rehearse(ctx, (tx) => restoreShown(tx, found, request));
      ready.push({ ...request, archiveId: id });
    } catch (error) {
      if (problemOf(error) === null) throw error;
      const packName = (await listPackNames(ctx, [packId])).get(packId) ?? "";
      changed.push({ packId, packName });
    }
  }
  await inTransaction(ctx, async (tx) => {
    for (const request of ready) {
      const payload = { ...request, person: ctx.actor.name };
      const id = await enqueueJob(tx, RESTORE_JOB, payload, `${RESTORE_JOB}:${request.archiveId}`);
      // It can wait there since an earlier request, for what was shown then.
      await renewQueuedJob(tx, id, payload);
    }
  });
  return { queued: ready.length, changed };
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
  { revision }: ShownRestore,
): Promise<Restored> {
  const restored = await restoreSidecar(tx, archiveId, sidecar);
  if (!isAsShown(revision, restored)) throw new RestoreError(CHANGED);
  return restored;
}

/** Does what a person asked for, as that person, in one transaction. */
export async function restorePack(
  ctx: Context,
  config: Config,
  request: ShownRestore,
  person: string,
): Promise<void> {
  const found = await findShown(ctx, config, request);
  const { archiveId, file } = found;
  await inTransaction(withActor(ctx, { source: "human", name: person }), async (tx) => {
    const { packId, loweredPacks } = await restoreShown(tx, found, request);
    await markSidecarApplied(tx, archiveId, file, false);
    await enqueueNewLicenseCopies(tx, { packId }, config);
    await refreshPackSearch(tx, packId);
    await refreshLicenseStates(tx, loweredPacks);
    await tx.events.record(tx, {
      type: "sidecar.restored",
      entity: "pack",
      entityId: packId,
      payload: { archiveId, sidecar: file.fingerprint, loweredPacks },
    });
  });
}
