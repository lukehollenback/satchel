import { sql } from "kysely";

import { type Context, touchStamp } from "../context.ts";
import { compareText } from "../rules/path-parts.ts";
import { inChunks } from "./chunks.ts";
import { type FieldOrigin, inheritDecisions, recordProvenance } from "./fields.ts";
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
export async function listPackFiles(ctx: Context, packId: string): Promise<readonly PackFile[]> {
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
    .where("files.pack_id", "=", packId)
    .execute();
  return rows
    .map(({ texture_refs, primary_file_id, ...file }) => ({
      ...file,
      references: texture_refs === null ? [] : (JSON.parse(texture_refs) as string[]),
      isPrimary: primary_file_id === file.id,
    }))
    .sort(
      (a, b) =>
        (a.frameIndex ?? 0) - (b.frameIndex ?? 0) ||
        Number(b.isPrimary) - Number(a.isPrimary) ||
        compareText(a.path, b.path),
    );
}

export interface PackAsset {
  readonly id: string;
  readonly status: PackStatus;
  readonly licenseId: string | null;
  readonly licenseState: string | null;
  /** Fields that a person wrote or accepted. */
  readonly decided: ReadonlySet<string>;
}

export async function listPackAssets(ctx: Context, packId: string): Promise<readonly PackAsset[]> {
  const assets = await ctx.db
    .selectFrom("assets")
    .select(["id", "status", "license_id as licenseId", "license_state as licenseState"])
    .where("pack_id", "=", packId)
    .execute();
  const decisions = await ctx.db
    .selectFrom("assets")
    .innerJoin("provenance", (join) =>
      join.onRef("provenance.entity_id", "=", "assets.id").on("provenance.entity", "=", "asset"),
    )
    .select(["assets.id", "provenance.field"])
    .where("assets.pack_id", "=", packId)
    .where((eb) =>
      eb.or([eb("provenance.source", "=", "human"), eb("provenance.accepted_at", "is not", null)]),
    )
    .execute();
  const fieldsById = Map.groupBy(decisions, (row) => row.id);
  return assets.map((asset) => ({
    ...asset,
    status: asset.status as PackStatus,
    decided: new Set(fieldsById.get(asset.id)?.map((row) => row.field)),
  }));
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
  for (const { id, assetId, frameIndex, form } of places) {
    await ctx.db
      .updateTable("files")
      .set({ asset_id: assetId, frame_index: frameIndex, form, ...stamp })
      .where("id", "=", id)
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

export async function setAssetStatus(
  ctx: Context,
  assetIds: readonly string[],
  status: PackStatus,
  origin: FieldOrigin = {},
): Promise<void> {
  for (const chunk of inChunks(assetIds)) {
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
 * it. Returns the fields that could not be passed on. Its license is left to the caller.
 */
export async function absorbAsset(
  ctx: Context,
  fromId: string,
  intoId: string,
): Promise<readonly string[]> {
  const lost = await inheritDecisions(ctx, fromId, intoId);
  await sql`
    UPDATE OR IGNORE asset_tags SET asset_id = ${intoId}
    WHERE asset_id = ${fromId} AND source = 'human'
  `.execute(ctx.db);
  await ctx.db.deleteFrom("asset_tags").where("asset_id", "=", fromId).execute();
  await ctx.db
    .deleteFrom("provenance")
    .where("entity", "=", "asset")
    .where("entity_id", "=", fromId)
    .execute();
  await ctx.db.deleteFrom("assets").where("id", "=", fromId).execute();
  return lost.filter((field) => field !== "license");
}
