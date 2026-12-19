import { sql } from "kysely";

import { type ActorSource, type Context, IMPORTER, touchStamp } from "../context.ts";
import type { AssetKind } from "../rules/kinds.ts";
import { compareText } from "../rules/path-parts.ts";
import { inChunks } from "./chunks.ts";
import {
  copyProvenance,
  type FieldOrigin,
  findDecided,
  inheritDecisions,
  recordProvenance,
} from "./fields.ts";
import type { PackStatus } from "./packs.ts";

/** A cataloged file with what grouping needs to know, and its place in its asset. */
export interface PackFile {
  readonly id: string;
  readonly path: string;
  readonly width: number | null;
  readonly height: number | null;
  readonly durationMs: number | null;
  readonly references: readonly string[];
  readonly assetId: string;
  readonly frameIndex: number | null;
  readonly form: string | null;
  readonly isPrimary: boolean;
}

/** A pack's files. Those of one asset come in its order: by frame, the primary file first, then path. */
export function listPackFiles(ctx: Context, packId: string): Promise<readonly PackFile[]> {
  return readFiles(ctx, "files.pack_id", [packId]);
}

/** The files of these assets, in the same order. */
export function listFilesOf(
  ctx: Context,
  assetIds: readonly string[],
): Promise<readonly PackFile[]> {
  return readFiles(ctx, "files.asset_id", assetIds);
}

async function readFiles(
  ctx: Context,
  column: "files.pack_id" | "files.asset_id",
  ids: readonly string[],
): Promise<readonly PackFile[]> {
  const files: PackFile[] = [];
  for (const chunk of inChunks(ids)) {
    const rows = await ctx.db
      .selectFrom("files")
      .innerJoin("assets", "assets.id", "files.asset_id")
      .select([
        "files.id",
        "files.rel_path as path",
        "files.width",
        "files.height",
        "files.duration_ms as durationMs",
        "files.texture_refs",
        "files.frame_index as frameIndex",
        "files.form",
        "assets.id as assetId",
        "assets.primary_file_id",
      ])
      .where(column, "in", chunk)
      .execute();
    for (const { texture_refs, primary_file_id, ...file } of rows) {
      files.push({
        ...file,
        references: texture_refs === null ? [] : (JSON.parse(texture_refs) as string[]),
        isPrimary: primary_file_id === file.id,
      });
    }
  }
  return files.sort(inAssetOrder);
}

/** By frame, the main file first, then path. */
export function inAssetOrder(
  a: Pick<PackFile, "path" | "frameIndex" | "isPrimary">,
  b: Pick<PackFile, "path" | "frameIndex" | "isPrimary">,
): number {
  return (
    (a.frameIndex ?? 0) - (b.frameIndex ?? 0) ||
    Number(b.isPrimary) - Number(a.isPrimary) ||
    compareText(a.path, b.path)
  );
}

/** Who wrote a value, and whether a person wrote or accepted it. */
export interface ValueOrigin {
  readonly source: ActorSource;
  readonly isDecided: boolean;
}

export interface PackAsset {
  readonly id: string;
  readonly packId: string;
  readonly name: string;
  readonly kind: AssetKind;
  readonly description: string | null;
  readonly style: string | null;
  readonly status: PackStatus;
  /** Null when the pack's license applies. */
  readonly licenseId: string | null;
  readonly licenseState: string | null;
  /** The copy of the asset's own license that a person confirmed it with. */
  readonly confirmedCopyId: string | null;
  /** A person split or merged it, so nothing else may change which files it has (spec §5.4). */
  readonly isGroupedByPerson: boolean;
  /** Every field that still has another value than the importer's first one. */
  readonly written: ReadonlyMap<string, ValueOrigin>;
}

export function listPackAssets(ctx: Context, packId: string): Promise<readonly PackAsset[]> {
  return readAssets(ctx, "pack_id", [packId]);
}

/** These assets, in any order. One that is gone is left out. */
export async function listAssets(
  ctx: Context,
  ids: readonly string[],
): Promise<readonly PackAsset[]> {
  const assets: PackAsset[] = [];
  for (const chunk of inChunks(ids)) assets.push(...(await readAssets(ctx, "id", chunk)));
  return assets;
}

async function readAssets(
  ctx: Context,
  column: "id" | "pack_id",
  values: readonly string[],
): Promise<readonly PackAsset[]> {
  const assets = await ctx.db
    .selectFrom("assets")
    .select(["id", "pack_id as packId", "name", "kind", "description", "style", "status"])
    .select(["license_id as licenseId", "license_state as licenseState"])
    .select(["confirmed_copy_id as confirmedCopyId", "grouped_by"])
    .where(column, "in", values)
    .execute();
  const rows = await ctx.db
    .selectFrom("provenance")
    .select(["entity_id as id", "field", "source", "accepted_at"])
    .where("entity", "=", "asset")
    // As a join, this would start from the provenance of every asset in the library.
    .where("entity_id", "in", (eb) =>
      eb.selectFrom("assets").select("assets.id").where(column, "in", values),
    )
    .where((eb) =>
      eb.or([
        eb("source", "!=", IMPORTER.source),
        eb("actor", "!=", IMPORTER.name),
        eb("accepted_at", "is not", null),
      ]),
    )
    .execute();
  const rowsById = Map.groupBy(rows, (row) => row.id);
  return assets.map(({ grouped_by, ...asset }) => ({
    ...asset,
    kind: asset.kind as AssetKind,
    status: asset.status as PackStatus,
    isGroupedByPerson: grouped_by !== null,
    written: new Map(
      rowsById.get(asset.id)?.map((row) => [
        row.field,
        {
          source: row.source as ActorSource,
          isDecided: row.source === "human" || row.accepted_at !== null,
        },
      ]),
    ),
  }));
}

/** Who gave each asset of a pack its tags. */
export async function listTagSources(
  ctx: Context,
  packId: string,
): Promise<ReadonlyMap<string, readonly ActorSource[]>> {
  const rows = await ctx.db
    .selectFrom("asset_tags")
    .innerJoin("assets", "assets.id", "asset_tags.asset_id")
    .select(["assets.id", "asset_tags.source"])
    .distinct()
    .where("assets.pack_id", "=", packId)
    .execute();
  return new Map(
    [...Map.groupBy(rows, (row) => row.id)].map(([id, tags]) => [
      id,
      tags.map((tag) => tag.source as ActorSource),
    ]),
  );
}

export interface FilePlace {
  readonly id: string;
  readonly assetId: string;
  readonly frameIndex: number | null;
  readonly form: string | null;
}

/** Puts files into assets. Their old assets may be left without files, for `absorbAsset`. */
export async function placeFiles(ctx: Context, places: readonly FilePlace[]): Promise<void> {
  const stamp = touchStamp(ctx);
  // An animation can have thousands of files, so they are not written one by one.
  for (const chunk of inChunks(places)) {
    const list = sql`json_each(${JSON.stringify(chunk)})`.as<"place">(sql.ref("place"));
    await ctx.db
      .updateTable("files")
      .from(list)
      .set({
        asset_id: sql<string>`place.value ->> 'assetId'`,
        frame_index: sql<number | null>`place.value ->> 'frameIndex'`,
        form: sql<string | null>`place.value ->> 'form'`,
        // Nobody was told that a file of an ignored asset is gone, so it is news in another one.
        gone_at: sql<string | null>`CASE
          WHEN files.missing = 1
            AND (SELECT status FROM assets WHERE id = files.asset_id) = 'ignored'
          THEN ${stamp.updated_at} ELSE files.gone_at END`,
        ...stamp,
      })
      .where("files.id", "=", sql<string>`place.value ->> 'id'`)
      .execute();
  }
}

export async function setPrimaryFile(ctx: Context, assetId: string, fileId: string): Promise<void> {
  await ctx.db
    .updateTable("assets")
    .set({ primary_file_id: fileId, ...touchStamp(ctx) })
    .where("id", "=", assetId)
    .execute();
}

/**
 * Nobody was told of the files that are gone from ignored assets. So they count as gone anew when
 * these stop being ignored, or an older dismissal would hide them (AC-U186).
 */
export async function renewLosses(ctx: Context, assetIds: readonly string[]): Promise<void> {
  const ignored = ctx.db
    .selectFrom("assets")
    .select("id")
    .where("id", "in", assetIds)
    .where("status", "=", "ignored");
  const stamp = touchStamp(ctx);
  await ctx.db
    .updateTable("files")
    .set({ gone_at: stamp.updated_at, ...stamp })
    .where("asset_id", "in", ignored)
    .where("missing", "=", 1)
    .execute();
}

export async function setAssetStatus(
  ctx: Context,
  assetIds: readonly string[],
  status: PackStatus,
  origin: FieldOrigin = {},
): Promise<void> {
  for (const chunk of inChunks(assetIds)) {
    if (status !== "ignored") await renewLosses(ctx, chunk);
    await ctx.db
      .updateTable("assets")
      .set({ status, ...touchStamp(ctx) })
      .where("id", "in", chunk)
      .execute();
  }
  await recordProvenance(ctx, "asset", assetIds, ["status"], origin);
}

/**
 * Removes an asset whose files all went to others, after passing on what a person decided about
 * it. Returns the fields that could not be passed on. Its license and status are up to the caller.
 */
export async function absorbAsset(
  ctx: Context,
  fromId: string,
  intoId: string,
): Promise<readonly string[]> {
  const lost = (await inheritDecisions(ctx, fromId, intoId)).filter((field) => field !== "tags");
  const decided = await findDecided(ctx, "asset", [fromId, intoId], "tags");
  if (decided.has(intoId)) {
    // Nobody adds to a list that a person edited (spec §3.1).
    if (decided.has(fromId) || (await hasPersonalTags(ctx, fromId))) lost.push("tags");
  } else if (decided.has(fromId)) {
    // The list as a whole is the person's, so it replaces one that others made.
    await ctx.db
      .deleteFrom("asset_tags")
      .where("asset_id", "=", intoId)
      .where("source", "!=", "human")
      .execute();
    await moveTags(ctx, [fromId], intoId, ["human", "agent", "importer"]);
    await copyProvenance(ctx, { entity: "asset", id: fromId }, intoId, "tags");
  } else {
    await moveTags(ctx, [fromId], intoId, ["human"]);
  }
  await removeAssets(ctx, [fromId]);
  return lost;
}

async function hasPersonalTags({ db }: Context, assetId: string): Promise<boolean> {
  const tags = db.selectFrom("asset_tags").select("id").where("asset_id", "=", assetId);
  return (await tags.where("source", "=", "human").limit(1).executeTakeFirst()) !== undefined;
}

/**
 * Gives an asset the tags that others have from these sources. Of several records for one tag, a
 * person's is kept, then the one that the asset has, and then that of the first of the others.
 */
export async function moveTags(
  ctx: Context,
  fromIds: readonly string[],
  intoId: string,
  sources: readonly ActorSource[],
): Promise<void> {
  const rows: { id: string; tag_id: string; asset_id: string; source: string }[] = [];
  for (const [ids, wanted] of [[[intoId], null] as const, [fromIds, sources] as const]) {
    for (const chunk of inChunks(ids)) {
      const found = await ctx.db
        .selectFrom("asset_tags")
        .select(["id", "tag_id", "asset_id", "source"])
        .where("asset_id", "in", chunk)
        .$if(wanted !== null, (query) => query.where("source", "in", wanted ?? []))
        .execute();
      rows.push(...found);
    }
  }
  const places = new Map([intoId, ...fromIds].map((id, index) => [id, index]));
  const rankOf = (row: (typeof rows)[number]): number =>
    (row.source === "human" ? 0 : places.size) + (places.get(row.asset_id) ?? 0);
  const best = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    const rival = best.get(row.tag_id);
    if (!rival || rankOf(row) < rankOf(rival)) best.set(row.tag_id, row);
  }
  const kept = new Set(best.values());
  const stale = rows.filter((row) => !kept.has(row)).map((row) => row.id);
  for (const chunk of inChunks(stale)) {
    await ctx.db.deleteFrom("asset_tags").where("id", "in", chunk).execute();
  }
  const moved = [...kept].filter((row) => row.asset_id !== intoId).map((row) => row.id);
  for (const chunk of inChunks(moved)) {
    await ctx.db
      .updateTable("asset_tags")
      .set({ asset_id: intoId, ...touchStamp(ctx) })
      .where("id", "in", chunk)
      .execute();
  }
}

/** Removes assets that have no files any more, with their tags and the records of their values. */
export async function removeAssets(ctx: Context, ids: readonly string[]): Promise<void> {
  for (const chunk of inChunks(ids)) {
    await ctx.db.deleteFrom("asset_tags").where("asset_id", "in", chunk).execute();
    await ctx.db
      .deleteFrom("provenance")
      .where("entity", "=", "asset")
      .where("entity_id", "in", chunk)
      .execute();
    await ctx.db.deleteFrom("assets").where("id", "in", chunk).execute();
  }
}
