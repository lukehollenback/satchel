import { assertHuman, type Context, IMPORTER, withActor } from "../context.ts";
import { inTransaction } from "../db/database.ts";
import { inChunks } from "./chunks.ts";
import { EditConflictError, NotFoundError } from "./errors.ts";
import { acceptValues, recordProvenance } from "./fields.ts";
import { namePacks, type PackStatus, refreshPackStatus } from "./packs.ts";
import { setAssetStatus } from "./regroup.ts";
import { refreshStatus } from "./search-index.ts";
import { acceptTags } from "./tags.ts";

/** Something failed before all of the packs were changed. Those that were changed stay (AC-R9). */
export class StoppedHalfwayError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "StoppedHalfwayError";
  }
}

/** The pack is not as it was shown, so what was done with it is undone. */
class OutdatedError extends Error {}

export interface ChangedPacks {
  /** In how many of the packs something changed. */
  readonly changed: number;
}

export interface ReviewedPacks extends ChangedPacks {
  /** The ids of those that changed since they were shown, and were left out. */
  readonly outdated: readonly string[];
}

/** A pack as a person saw it. */
export interface ShownPack {
  readonly id: string;
  /** Its `packs.revision` then. */
  readonly revision: string;
}

/**
 * Marks the assets of these packs as reviewed, and accepts what agents and the importer said about
 * them, as far as the person saw it (spec §10). Ignored assets stay ignored, and no license is
 * confirmed by it (AC-R7).
 */
export function reviewPacks(ctx: Context, packs: readonly ShownPack[]): Promise<ReviewedPacks> {
  assertHuman(ctx, "mark packs as reviewed");
  const shown = new Map(packs.map((pack) => [pack.id, pack.revision]));
  return changeEach(ctx, [...shown.keys()], async (tx, packId) => {
    const isOutdated = (await readRevision(tx, packId)) !== shown.get(packId);
    const assets = await listAssetsWith(tx, packId, ["imported", "analyzed", "reviewed"]);
    const ids = assets.map(({ id }) => id);
    const waiting = assets.filter((asset) => asset.status !== "reviewed").map(({ id }) => id);
    await setAssetStatus(tx, waiting, "reviewed");
    await refreshStatus(tx, waiting, "reviewed");
    await refreshPackStatus(tx, packId);
    await recordChosenByRules(tx, ids);
    const accepted =
      (await acceptValues(tx, "pack", [packId])) +
      (await acceptValues(tx, "asset", ids)) +
      (await acceptTags(tx, "pack", [packId])).length +
      (await acceptTags(tx, "asset", ids)).length;
    if (waiting.length + accepted === 0) return false;
    // Only now, because a pack in which nothing is left to do is done. It has another revision too
    // when the same request was stopped halfway (AC-R9).
    if (isOutdated) throw new OutdatedError(packId);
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
export async function sendPacksBack(
  ctx: Context,
  packIds: readonly string[],
): Promise<ChangedPacks> {
  assertHuman(ctx, "send packs back to agents");
  const { changed } = await changeEach(ctx, [...new Set(packIds)], async (tx, packId) => {
    const assets = await listAssetsWith(tx, packId, ["analyzed", "reviewed"]);
    if (assets.length === 0) return false;
    const ids = assets.map(({ id }) => id);
    // As the person's, like an asset that is taken back. So others can raise it and not set it aside.
    await setAssetStatus(tx, ids, "imported");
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
  return { changed };
}

/**
 * Gives each main file that only the rules chose the record that others have, so that the review
 * accepts it like them.
 */
async function recordChosenByRules(ctx: Context, assetIds: readonly string[]): Promise<void> {
  for (const chunk of inChunks(assetIds)) {
    const rows = await ctx.db
      .selectFrom("assets")
      .select("id")
      .where("id", "in", chunk)
      .where("primary_file_id", "is not", null)
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom("provenance")
              .select("provenance.id")
              .where("entity", "=", "asset")
              .whereRef("entity_id", "=", "assets.id")
              .where("field", "=", "primary_file"),
          ),
        ),
      )
      .execute();
    const ids = rows.map(({ id }) => id);
    await recordProvenance(withActor(ctx, IMPORTER), "asset", ids, ["primary_file"]);
  }
}

async function readRevision({ db }: Context, packId: string): Promise<string> {
  const pack = db.selectFrom("packs").select("revision").where("id", "=", packId);
  return String((await pack.executeTakeFirstOrThrow()).revision);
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
): Promise<ReviewedPacks> {
  const ids = await listChangeable(ctx, packIds);
  let changed = 0;
  const outdated: string[] = [];
  for (const [done, id] of ids.entries()) {
    try {
      if (await inTransaction(ctx, (tx) => change(tx, id))) changed += 1;
    } catch (cause) {
      if (cause instanceof OutdatedError) {
        outdated.push(id);
        continue;
      }
      const [how, rest] = done === 0 ? ["None", "them"] : [`Only ${done}`, "the rest"];
      throw new StoppedHalfwayError(
        `${how} of ${done === 0 ? "the " : ""}${ids.length} packs were done, because something went wrong in Satchel. Try again to do ${rest}.`,
        { cause },
      );
    }
  }
  return { changed, outdated };
}

/**
 * These packs without those that are set aside as a whole, which a person decides about elsewhere.
 * Nobody can have seen the assets of a pack that has none or still waits for its import.
 */
async function listChangeable(ctx: Context, ids: readonly string[]): Promise<readonly string[]> {
  const packs = new Map<string, { readonly name: string; readonly status: string }>();
  const filled = new Set<string>();
  for (const chunk of inChunks(ids)) {
    const rows = await ctx.db
      .selectFrom("packs")
      .select(["id", "name", "status"])
      .where("id", "in", chunk)
      .execute();
    for (const { id, ...pack } of rows) packs.set(id, pack);
    const owners = await ctx.db
      .selectFrom("assets")
      .select("pack_id as packId")
      .distinct()
      .where("pack_id", "in", chunk)
      .execute();
    for (const { packId } of owners) filled.add(packId);
  }
  const missing = ids.find((id) => !packs.has(id));
  if (missing !== undefined) throw new NotFoundError("pack", missing);
  const wanted = [...packs].filter(([, pack]) => pack.status !== "ignored");
  for (const [isWrong, what] of [
    [([, pack]: (typeof wanted)[number]) => pack.status === "staged", "are not imported yet"],
    [([id]: (typeof wanted)[number]) => !filled.has(id), "have no assets"],
  ] as const) {
    const wrong = wanted.filter(isWrong).map(([, pack]) => pack);
    if (wrong.length === 0) continue;
    throw new EditConflictError(
      `These packs ${what}, so nothing was changed: ${namePacks(wrong)}.`,
    );
  }
  return wanted.map(([id]) => id);
}
