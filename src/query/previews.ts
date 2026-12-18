import { auditStamp, type Context } from "../context.ts";
import { inTransaction } from "../db/database.ts";
import type { AssetKind } from "../rules/kinds.ts";
import { loadTags } from "./asset-cards.ts";

/** The event that a preview could not be made. Nothing in the library changed then. */
export const PREVIEW_FAILED = "preview.failed";

export interface PreviewAssetFile {
  /** Relative to the pack. */
  readonly path: string;
  readonly sha256: string;
  readonly size: number;
  readonly width: number | null;
  readonly height: number | null;
  readonly frameIndex: number | null;
  readonly isPrimary: boolean;
}

/** What decides how an asset is shown. */
export interface PreviewAsset {
  readonly kind: AssetKind;
  readonly style: string | null;
  /** The asset's tags and those of its pack. */
  readonly tags: readonly string[];
  /** The folder of the pack, relative to the library. */
  readonly packFolder: string;
  readonly files: readonly PreviewAssetFile[];
}

/** Null when there is no such asset. */
export async function loadPreviewAsset(
  ctx: Context,
  assetId: string,
): Promise<PreviewAsset | null> {
  const asset = await ctx.db
    .selectFrom("assets")
    .innerJoin("packs", "packs.id", "assets.pack_id")
    .select(["assets.kind", "assets.style", "assets.primary_file_id", "packs.root_path"])
    .where("assets.id", "=", assetId)
    .executeTakeFirst();
  if (!asset) return null;
  const files = await ctx.db
    .selectFrom("files")
    .select(["id", "rel_path as path", "sha256", "size", "width", "height"])
    .select("frame_index as frameIndex")
    .where("asset_id", "=", assetId)
    .orderBy("rel_path")
    .execute();
  return {
    kind: asset.kind as AssetKind,
    style: asset.style,
    tags: (await loadTags(ctx, [assetId])).get(assetId) ?? [],
    packFolder: asset.root_path,
    files: files.map(({ id, ...file }) => ({ ...file, isPrimary: id === asset.primary_file_id })),
  };
}

/** Why the preview with this key could not be made, or null when nobody has seen it fail. */
export async function findPreviewFailure(ctx: Context, key: string): Promise<string | null> {
  const row = await ctx.db
    .selectFrom("preview_failures")
    .select("reason")
    .where("content_key", "=", key)
    .executeTakeFirst();
  return row?.reason ?? null;
}

/** Keeps the first reason. Assets with equal files share it, and the event names the one asked for. */
export async function recordPreviewFailure(
  ctx: Context,
  failure: { readonly key: string; readonly reason: string; readonly assetId: string },
): Promise<void> {
  const { key, reason, assetId } = failure;
  await inTransaction(ctx, async (tx) => {
    const { numInsertedOrUpdatedRows } = await tx.db
      .insertInto("preview_failures")
      .values({ id: tx.newId(), content_key: key, reason, ...auditStamp(tx) })
      .onConflict((conflict) => conflict.column("content_key").doNothing())
      .executeTakeFirstOrThrow();
    if (numInsertedOrUpdatedRows === 0n) return;
    await tx.events.record(tx, {
      type: PREVIEW_FAILED,
      entity: "asset",
      entityId: assetId,
      payload: { key, reason },
    });
  });
}
