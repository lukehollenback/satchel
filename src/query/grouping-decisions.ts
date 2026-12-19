import {
  assertHuman,
  auditStamp,
  type Context,
  IMPORTER,
  touchStamp,
  withActor,
} from "../context.ts";
import { inSnapshot, inTransaction } from "../db/database.ts";
import { type AssetDraft, packNameOf, planAssets } from "../plan-assets.ts";
import { orderSeries } from "../rules/grouping.ts";
import type { AssetKind } from "../rules/kinds.ts";
import { loadWholeAssets, type WholeAsset } from "./asset-revision.ts";
import { insertAssets } from "./assets.ts";
import { inChunks } from "./chunks.ts";
import { InvalidInputError, NotFoundError } from "./errors.ts";
import { copyProvenance, dropProvenance, recordProvenance } from "./fields.ts";
import { carryLicense, carryStatus, getPackLicense, isDecided } from "./group-heritage.ts";
import { listLicenseNames } from "./licenses.ts";
import { lowestStatus, refreshPackStatus } from "./packs.ts";
import { moveTags, type PackAsset, type PackFile, placeFiles, removeAssets } from "./regroup.ts";
import { refreshPackSearch } from "./search-index.ts";

// How a person corrects which files belong together (spec §5.4). What is decided here is marked on
// the assets, and nothing but another decision of a person changes it.

/** An asset is no longer as the person saw it. Nothing was changed. */
export class GroupingConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GroupingConflictError";
  }
}

/** An asset, as the page showed it. */
export interface ShownAsset {
  readonly assetId: string;
  readonly revision: string;
}

/** The files that a split takes away. */
export interface SplitChoice extends ShownAsset {
  readonly fileIds: readonly string[];
}

export interface AssetSplit extends SplitChoice {
  /** The name of the new asset. */
  readonly name: string;
}

/** What the asset that stays is after a split. Both follow from its files (spec §5.4). */
export interface RemainingAsset {
  readonly name: string;
  readonly kind: AssetKind;
}

export interface SplitResult {
  /** Of the new asset. */
  readonly id: string;
  readonly remaining: RemainingAsset;
}

export interface AssetMerge extends ShownAsset {
  /** The assets whose files move into this one. */
  readonly others: readonly ShownAsset[];
}

/** A value that a person wrote or accepted, and that the merged asset does not have. */
export interface DroppedValue {
  readonly assetName: string;
  readonly field: string;
  readonly value: string;
}

export interface MergeResult {
  readonly dropped: readonly DroppedValue[];
  /** A person had reviewed some of the files, and the asset does not count as reviewed now. */
  readonly needsReview: boolean;
  /** A person had confirmed the license for some of the files, and it is not confirmed now. */
  readonly needsConfirmation: boolean;
}

/** Says what a split would make of the asset that stays, and changes nothing (AC-U142). */
export function foretellSplit(ctx: Context, choice: SplitChoice): Promise<RemainingAsset> {
  return inSnapshot(ctx, async (tx) => (await planSplit(tx, choice)).remaining);
}

/**
 * Makes a new asset of some files of another one. Both keep what was said about
 * the whole: its tags, values, status and license, each with the record of who gave it (AC-I34).
 */
export async function splitAsset(
  ctx: Context,
  { name, ...choice }: AssetSplit,
): Promise<SplitResult> {
  assertHuman(ctx, "split an asset");
  return inTransaction(ctx, async (tx) => {
    const { whole, before, taken, left, changes, remaining } = await planSplit(tx, choice);
    const { asset, files } = whole;
    const newId = await insertPart(tx, whole, taken, {
      name,
      keepsKind: taken.kind === before.kind,
    });
    await placeFiles(tx, [
      ...listMoves(files, taken.files, newId),
      ...listMoves(files, left.files, asset.id),
    ]);
    await writeDerived(withActor(tx, IMPORTER), asset, { mainId: left.mainId, ...changes });
    if (isDecided(asset, "primary_file")) {
      // The file that a person chose goes with its part, and the rules chose for the other one.
      const part = { entity: "asset", id: asset.id } as const;
      if (taken.mainId === before.mainId) await copyProvenance(tx, part, newId, "primary_file");
      if (left.mainId !== before.mainId) {
        await dropProvenance(tx, "asset", asset.id, "primary_file");
      }
    }
    await finish(tx, asset.packId, [asset.id, newId]);
    await tx.events.record(tx, {
      type: "asset.split",
      entity: "asset",
      entityId: asset.id,
      payload: { newAssetId: newId, name, files: taken.files.length },
    });
    return { id: newId, remaining };
  });
}

/** Finds out what a split makes of both assets, or refuses it. */
async function planSplit(ctx: Context, { fileIds, ...shown }: SplitChoice) {
  const [whole] = await loadAsShown(ctx, [shown]);
  const { asset, files } = whole;
  const wanted = new Set(fileIds);
  const part = files.filter((file) => wanted.has(file.id));
  const rest = files.filter((file) => !wanted.has(file.id));
  if (wanted.size === 0) throw new InvalidInputError("Choose at least one file to split off.");
  if (part.length < wanted.size) {
    throw new InvalidInputError(`One of the files is not in the asset "${asset.name}".`);
  }
  if (rest.length === 0) {
    throw new InvalidInputError(
      `An asset cannot be split into all of its files. Leave at least one in "${asset.name}".`,
    );
  }
  const packName = await getFirstPackName(ctx, asset.packId);
  const before = describe(files, packName);
  const left = describe(arrange(rest), packName);
  const taken = describe(arrange(part), packName);
  const isNamedByMain = !asset.written.has("name") && left.mainId !== before.mainId;
  const changes = {
    ...(isNamedByMain ? { name: left.name } : {}),
    ...chooseKind(asset, before.kind, left.kind),
  };
  const remaining: RemainingAsset = { name: asset.name, kind: asset.kind, ...changes };
  return { whole, before, taken, left, changes, remaining };
}

/**
 * Puts the files of other assets into one, which keeps its id and its name. The others are gone
 * afterwards. Returns what a person had decided about them and what the one does not have. A page
 * whose answer was lost asks again, and gets the answer to the first time (AC-U143).
 */
export async function mergeAssets(
  ctx: Context,
  { others: shownOthers, ...shown }: AssetMerge,
): Promise<MergeResult> {
  assertHuman(ctx, "merge assets");
  return inTransaction(ctx, async (tx) => {
    if (shownOthers.length === 0) {
      throw new InvalidInputError("Choose at least one other asset to merge.");
    }
    const ids = [shown, ...shownOthers].map((one) => one.assetId);
    if (new Set(ids).size < ids.length) {
      throw new InvalidInputError(
        "An asset cannot be merged with itself, or with another one twice.",
      );
    }
    const earlier = await findSameMerge(tx, ids);
    if (earlier !== null) return earlier;
    const [target, ...others] = await loadAsShown(tx, [shown, ...shownOthers]);
    const all: NonEmpty<WholeAsset> = [target, ...others];
    const { asset } = target;
    const { packId } = asset;
    if (others.some((other) => other.asset.packId !== packId)) {
      throw new InvalidInputError("Only assets of the same pack can be merged.");
    }
    await assertOneLicense(tx, all);

    const importer = withActor(tx, IMPORTER);
    const packName = await getFirstPackName(tx, packId);
    const before = describe(target.files, packName);
    const merged = describe(joinFiles(all), packName);
    const origins = all.map((one) => one.asset);
    const heir = { assetId: asset.id, origins };
    await placeFiles(
      tx,
      listMoves(
        all.flatMap((one) => one.files),
        merged.files,
        asset.id,
      ),
    );
    const kind = chooseKind(asset, before.kind, merged.kind);
    await writeDerived(importer, asset, { mainId: merged.mainId, ...kind });
    const texts = await inheritTexts(tx, origins);
    const derived = lowestStatus(origins.map((origin) => origin.status));
    const needsReview = await carryStatus(importer, heir, { current: asset.status, derived });
    const needsConfirmation = await carryLicense(importer, heir, asset, {
      id: packId,
      license: await getPackLicense(tx, packId),
    });
    const otherIds = others.map((other) => other.asset.id);
    // Nobody else may add to a list that a person edited, so it only takes what is a person's.
    const isListEdited = isDecided(asset, "tags");
    await moveTags(
      tx,
      otherIds,
      asset.id,
      isListEdited ? ["human"] : ["human", "agent", "importer"],
    );
    const edited = others.find((other) => isDecided(other.asset, "tags"));
    if (edited && !isListEdited) {
      await copyProvenance(tx, { entity: "asset", id: edited.asset.id }, asset.id, "tags");
    }
    await removeAssets(tx, otherIds);
    await finish(tx, packId, [asset.id]);

    const result: MergeResult = {
      dropped: listDropped(origins, { name: asset.name, kind: asset.kind, ...kind, ...texts }),
      needsReview,
      needsConfirmation,
    };
    const absorbed = others.map((other) => ({ id: other.asset.id, name: other.asset.name }));
    await tx.events.record(tx, {
      type: "asset.merged",
      entity: "asset",
      entityId: asset.id,
      payload: { absorbed, ...result } satisfies MergeRecord,
    });
    return result;
  });
}

/** What the events keep of a merge. */
interface MergeRecord extends MergeResult {
  readonly absorbed: readonly { readonly id: string; readonly name: string }[];
}

/** What the last change of these files did, when it was exactly this merge. */
async function findSameMerge(
  { db }: Context,
  [targetId = "", ...otherIds]: readonly string[],
): Promise<MergeResult | null> {
  const first = db
    .selectFrom("assets")
    .select("id")
    .where("id", "=", otherIds[0] ?? "");
  // An id is never used twice, so none of them can be back after they were merged.
  if ((await first.executeTakeFirst()) !== undefined) return null;
  const last = await db
    .selectFrom("events")
    .select(["type", "payload"])
    .where("entity", "=", "asset")
    .where("entity_id", "=", targetId)
    .where("type", "in", ["asset.split", "asset.merged"])
    .orderBy("id", "desc")
    .executeTakeFirst();
  if (last?.type !== "asset.merged") return null;
  const { absorbed, ...result } = JSON.parse(last.payload ?? "") as MergeRecord;
  const wanted = new Set(otherIds);
  const isSame = absorbed.length === wanted.size && absorbed.every(({ id }) => wanted.has(id));
  return isSame ? result : null;
}

type NonEmpty<T> = readonly [T, ...T[]];

/** Loads the assets in this order, and refuses when one is gone or was shown in another way. */
async function loadAsShown(
  ctx: Context,
  shown: NonEmpty<ShownAsset>,
): Promise<NonEmpty<WholeAsset>> {
  const found = await loadWholeAssets(
    ctx,
    shown.map((one) => one.assetId),
  );
  const load = ({ assetId, revision }: ShownAsset): WholeAsset => {
    const whole = found.get(assetId);
    if (!whole) throw new NotFoundError("asset", assetId);
    if (whole.revision === revision) return whole;
    throw new GroupingConflictError(
      `The asset "${whole.asset.name}" changed since the page was opened, so nothing was changed. Look at it again.`,
    );
  };
  const [first, ...rest] = shown;
  return [load(first), ...rest.map(load)];
}

/** Files under different licenses are never put into one asset (spec §6.3). */
async function assertOneLicense(ctx: Context, assets: readonly WholeAsset[]): Promise<void> {
  const ids = [...new Set(assets.map((one) => one.license.id))];
  if (ids.length === 1) return;
  const names = await listLicenseNames(
    ctx,
    ids.filter((id) => id !== null),
  );
  const found = ids.map((id) => (id === null ? "no license" : `"${names.get(id)}"`));
  const more = found.length > 2 ? ` and ${found.length - 2} more` : "";
  throw new InvalidInputError(
    `The assets are under different licenses, so they cannot be merged: ${found.slice(0, 2).join(" and ")}${more}.`,
  );
}

/** Files that play one after the other. Others can be among them, which have no number. */
const isAnimation = (files: readonly PackFile[]): boolean =>
  files.filter((file) => file.frameIndex !== null).length > 1;

/** Numbers the frames from 0 without a gap. One alone is no frame. */
function arrange(files: readonly PackFile[]): readonly PackFile[] {
  const isAnimated = isAnimation(files);
  let next = 0;
  return files.map((file) => {
    if (file.frameIndex === null) return file;
    const frameIndex = isAnimated ? next : null;
    next += 1;
    return { ...file, frameIndex };
  });
}

/** All files of these assets in the order that they have in one, with the main file of the first. */
function joinFiles(assets: NonEmpty<WholeAsset>): readonly PackFile[] {
  const [target] = assets;
  const all = assets.flatMap((one) => one.files);
  const canHaveGaps = assets.some((one) => isAnimation(one.files));
  const series = orderSeries(all, { canHaveGaps });
  const joined = series?.map((file, frameIndex) => ({ ...file, frameIndex })) ?? arrange(all);
  // An animation is shown by its first frame, which can be another one now, unless somebody chose.
  const main = target.files.find((file) => file.isPrimary);
  const isChosen =
    isDecided(target.asset, "primary_file") ||
    (isAnimation(target.files) && main?.frameIndex !== 0);
  const keepsMain = isChosen || !isAnimation(joined);
  return joined.map((file) => ({ ...file, isPrimary: keepsMain && file.id === main?.id }));
}

interface Description {
  readonly files: readonly PackFile[];
  readonly mainId: string;
  /** What the import would have called these files, and which kind it would have given them. */
  readonly name: string;
  readonly kind: AssetKind;
}

/** Says what the rules make of files that are one asset. Their main file is found if it left. */
function describe(files: readonly PackFile[], packName: string): Description {
  const drafts = planAssets(files, packName);
  const isAnimated = isAnimation(files);
  const main = files.find((file) => file.isPrimary) ?? chooseMain(files, drafts);
  if (!main) throw new Error("An asset has no files.");
  const [only, ...others] = drafts;
  const isOneGroup = only && others.length === 0 && only.group.primary === main.path;
  const [draft = only] =
    isOneGroup && !isAnimated
      ? drafts
      : planAssets(files, packName, {
          groups: [
            {
              asset: isAnimated ? { kind: "animation" } : {},
              files: files.map((file) => file.path),
              primary: main.path,
            },
          ],
        });
  if (!draft) throw new Error("The rules gave no asset for some files.");
  return { files, mainId: main.id, name: draft.name, kind: draft.kind };
}

/** The first frame, or the main file of the first group that the rules know a kind for. */
function chooseMain(
  files: readonly PackFile[],
  drafts: readonly AssetDraft[],
): PackFile | undefined {
  if (isAnimation(files)) return files.find((file) => file.frameIndex !== null);
  const draft = drafts.find((candidate) => candidate.kind !== "other") ?? drafts[0];
  return files.find((file) => file.path === draft?.group.primary);
}

/** The files whose place is another one than before. */
function listMoves(
  before: readonly PackFile[],
  after: readonly PackFile[],
  assetId: string,
): Parameters<typeof placeFiles>[1] {
  const old = new Map(before.map((file) => [file.id, file]));
  return after
    .filter(({ id, frameIndex }) => {
      const was = old.get(id);
      return was?.assetId !== assetId || was.frameIndex !== frameIndex;
    })
    .map(({ id, frameIndex, form }) => ({ id, assetId, frameIndex, form }));
}

/**
 * The kind that an asset gets when its files change, or nothing when it keeps the one it has. What
 * somebody wrote stays as long as the rules see the same kind of files, and a person's always does.
 */
function chooseKind(
  asset: PackAsset,
  before: AssetKind,
  after: AssetKind,
): { readonly kind?: AssetKind } {
  const isKept = asset.written.has("kind") && (before === after || isDecided(asset, "kind"));
  return isKept || asset.kind === after ? {} : { kind: after };
}

/** Writes what follows from the files of an asset. No event, because a decision records its own. */
async function writeDerived(
  importer: Context,
  { id }: PackAsset,
  { mainId, ...values }: { mainId: string; name?: string; kind?: AssetKind },
): Promise<void> {
  await importer.db
    .updateTable("assets")
    .set({ primary_file_id: mainId, ...values, ...touchStamp(importer) })
    .where("id", "=", id)
    .execute();
  const fields = Object.keys(values);
  if (fields.length > 0) await recordProvenance(importer, "asset", [id], fields);
}

/** Adds the new asset of a split, with everything that was said about the whole. */
async function insertPart(
  ctx: Context,
  { asset, license }: WholeAsset,
  { files, mainId, kind }: Description,
  { name, keepsKind }: { readonly name: string; readonly keepsKind: boolean },
): Promise<string> {
  const importer = withActor(ctx, IMPORTER);
  const { description, style, status } = asset;
  const main = files.find((file) => file.id === mainId)?.path ?? "";
  const part = { name, kind: keepsKind ? asset.kind : kind, status, primary: main, members: [] };
  const fileIds = new Map(files.map((file) => [file.path, file.id]));
  const [id = ""] = await insertAssets(importer, asset.packId, [part], fileIds);
  await ctx.db.updateTable("assets").set({ description, style }).where("id", "=", id).execute();
  await recordProvenance(ctx, "asset", [id], ["name"]);
  const from = { entity: "asset", id: asset.id } as const;
  for (const field of ["description", "style", "status", "tags", ...(keepsKind ? ["kind"] : [])]) {
    await copyProvenance(importer, from, id, field);
  }
  const pack = { id: asset.packId, license };
  await carryLicense(importer, { assetId: id, origins: [asset] }, null, pack);
  await copyTags(ctx, asset.id, id);
  return id;
}

async function copyTags(ctx: Context, fromId: string, toId: string): Promise<void> {
  const rows = await ctx.db
    .selectFrom("asset_tags")
    .select(["tag_id", "source", "confidence"])
    .where("asset_id", "=", fromId)
    .execute();
  const stamp = auditStamp(ctx);
  for (const chunk of inChunks(rows)) {
    await ctx.db
      .insertInto("asset_tags")
      .values(chunk.map((row) => ({ ...row, id: ctx.newId(), asset_id: toId, ...stamp })))
      .execute();
  }
}

const TEXT_FIELDS = ["description", "style"] as const;

type Texts = Readonly<Record<(typeof TEXT_FIELDS)[number], string | null>>;

/**
 * Gives the first asset the description and style that a person decided about on another one, or
 * that anybody gave there when it has none itself (AC-I35). Returns what it has then.
 */
async function inheritTexts(
  ctx: Context,
  [target, ...others]: readonly PackAsset[],
): Promise<Texts> {
  if (!target) throw new Error("A merge needs an asset that stays.");
  const texts = { description: target.description, style: target.style };
  for (const field of TEXT_FIELDS) {
    if (isDecided(target, field)) continue;
    const given = others.filter((other) => other[field] !== null);
    // A person can also have said that there is none, which counts more than what others wrote.
    const source =
      given.find((other) => isDecided(other, field)) ??
      others.find((other) => isDecided(other, field)) ??
      (target[field] === null ? given[0] : undefined);
    if (!source) continue;
    texts[field] = source[field];
    await ctx.db
      .updateTable("assets")
      .set({ [field]: source[field], ...touchStamp(ctx) })
      .where("id", "=", target.id)
      .execute();
    await copyProvenance(ctx, { entity: "asset", id: source.id }, target.id, field);
  }
  return texts;
}

/** What a person wrote or accepted on any of the assets and the merged one has in another way. */
function listDropped(
  origins: readonly PackAsset[],
  merged: Texts & { readonly name: string; readonly kind: string },
): readonly DroppedValue[] {
  // An asset is only ignored when all of its parts were. Reviews are told on their own.
  const isIgnored = origins.every((origin) => origin.status === "ignored");
  return origins.flatMap((origin) => {
    const values = (["name", "kind", ...TEXT_FIELDS] as const).flatMap((field) => {
      const value = origin[field];
      if (value === null || value === merged[field] || !isDecided(origin, field)) return [];
      return [{ assetName: origin.name, field, value }];
    });
    const wasIgnored = origin.status === "ignored" && isDecided(origin, "status");
    if (isIgnored || !wasIgnored) return values;
    return [...values, { assetName: origin.name, field: "status", value: "ignored" }];
  });
}

/** What every decision ends with. The marks keep later sidecars away from the files (AC-S16). */
async function finish(ctx: Context, packId: string, assetIds: readonly string[]): Promise<void> {
  await ctx.db
    .updateTable("assets")
    .set({ grouped_by: "human", ...touchStamp(ctx) })
    .where("id", "in", assetIds)
    .execute();
  await refreshPackStatus(ctx, packId);
  await refreshPackSearch(ctx, packId);
}

/** The name that the import gave a pack, from which it derived the names of some assets. */
async function getFirstPackName(ctx: Context, packId: string): Promise<string> {
  const archive = await ctx.db
    .selectFrom("archives")
    .select(["path", "kind"])
    .where("pack_id", "=", packId)
    .orderBy("id")
    .executeTakeFirst();
  if (archive) return packNameOf(archive);
  const pack = ctx.db.selectFrom("packs").select("name").where("id", "=", packId);
  return (await pack.executeTakeFirstOrThrow()).name;
}
