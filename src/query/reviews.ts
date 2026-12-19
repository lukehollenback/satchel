import { assertHuman, type Context, IMPORTER, withActor } from "../context.ts";
import { inTransaction } from "../db/database.ts";
import { inChunks } from "./chunks.ts";
import { EditConflictError, NotFoundError } from "./errors.ts";
import { acceptValues } from "./fields.ts";
import { namePacks, type PackStatus, refreshPackStatus } from "./packs.ts";
import { setAssetStatus } from "./regroup.ts";
import { refreshStatus } from "./search-index.ts";

/** Something failed after some of the packs were changed. Those stay (AC-R9). */
export class StoppedHalfwayError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "StoppedHalfwayError";
  }
}

export interface ChangedPacks {
  /** In how many of the packs something changed. */
  readonly changed: number;
}

/**
 * Marks the assets of these packs as reviewed, and accepts what agents and the importer said about
 * them (spec §10). Ignored assets stay ignored, and no license is confirmed by it (AC-R7).
 */
export function reviewPacks(ctx: Context, packIds: readonly string[]): Promise<ChangedPacks> {
  assertHuman(ctx, "mark packs as reviewed");
  return changeEach(ctx, packIds, async (tx, packId) => {
    const assets = await listAssetsWith(tx, packId, ["imported", "analyzed", "reviewed"]);
    const waiting = assets.filter((asset) => asset.status !== "reviewed").map(({ id }) => id);
    await setAssetStatus(tx, waiting, "reviewed");
    await refreshStatus(tx, waiting, "reviewed");
    await refreshPackStatus(tx, packId);
    const accepted =
      (await acceptValues(tx, "pack", [packId])) +
      (await acceptValues(
        tx,
        "asset",
        assets.map(({ id }) => id),
      ));
    if (waiting.length + accepted === 0) return false;
    await tx.events.record(tx, {
      type: "pack.reviewed",
      entity: "pack",
      entityId: packId,
      payload: { assets: waiting.length },
    });
    return true;
  });
}

/** Offers the assets of these packs to agents again. What a person wrote or accepted stays (AC-R4). */
export function sendPacksBack(ctx: Context, packIds: readonly string[]): Promise<ChangedPacks> {
  assertHuman(ctx, "send packs back to agents");
  return changeEach(ctx, packIds, async (tx, packId) => {
    const assets = await listAssetsWith(tx, packId, ["analyzed", "reviewed"]);
    if (assets.length === 0) return false;
    const ids = assets.map(({ id }) => id);
    // As after an import, so that nothing keeps an agent or a sidecar from raising it again.
    await setAssetStatus(withActor(tx, IMPORTER), ids, "imported");
    await refreshStatus(tx, ids, "imported");
    await refreshPackStatus(tx, packId);
    await tx.events.record(tx, {
      type: "pack.sent_back",
      entity: "pack",
      entityId: packId,
      payload: { assets: ids.length },
    });
    return true;
  });
}

function listAssetsWith({ db }: Context, packId: string, statuses: readonly PackStatus[]) {
  return db
    .selectFrom("assets")
    .select(["id", "status"])
    .where("pack_id", "=", packId)
    .where("status", "in", statuses)
    .execute();
}

/**
 * Changes one pack after the other, each in a transaction of its own. A whole library takes long,
 * and one transaction would hold up every import and every other change for all of that time.
 */
async function changeEach(
  ctx: Context,
  packIds: readonly string[],
  change: (tx: Context, packId: string) => Promise<boolean>,
): Promise<ChangedPacks> {
  const ids = [...new Set(packIds)];
  await assertImported(ctx, ids);
  let changed = 0;
  for (const [done, id] of ids.entries()) {
    try {
      if (await inTransaction(ctx, (tx) => change(tx, id))) changed += 1;
    } catch (cause) {
      if (done === 0) throw cause;
      throw new StoppedHalfwayError(
        `Only ${done} of ${ids.length} packs were done, because something went wrong in Satchel. Try again to do the rest.`,
        { cause },
      );
    }
  }
  return { changed };
}

/** Nobody can have seen the files of a pack that still waits for its import. */
async function assertImported({ db }: Context, ids: readonly string[]): Promise<void> {
  const packs = new Map<string, { readonly name: string; readonly status: string }>();
  for (const chunk of inChunks(ids)) {
    const rows = await db
      .selectFrom("packs")
      .select(["id", "name", "status"])
      .where("id", "in", chunk)
      .execute();
    for (const { id, ...pack } of rows) packs.set(id, pack);
  }
  const missing = ids.find((id) => !packs.has(id));
  if (missing !== undefined) throw new NotFoundError("pack", missing);
  const staged = [...packs.values()].filter((pack) => pack.status === "staged");
  if (staged.length === 0) return;
  throw new EditConflictError(
    `These packs are not imported yet, so nothing was changed: ${namePacks(staged)}.`,
  );
}
