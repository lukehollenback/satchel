import { type Context, IMPORTER } from "../context.ts";
import { dropProvenance, recordProvenance } from "./fields.ts";
import { refreshPackStatus } from "./packs.ts";
import { setAssetStatus } from "./regroup.ts";

// A pack has the status of its assets (spec §3), so a person sets it aside by setting aside all of
// them (spec §3.1).

/** Marks the assets that were set aside with their pack, which come back with it (AC-D16). */
const WITH_PACK = "Set aside with its pack.";

export async function hasAssets({ db }: Context, packId: string): Promise<boolean> {
  const asset = db.selectFrom("assets").select("id").where("pack_id", "=", packId).limit(1);
  return (await asset.executeTakeFirst()) !== undefined;
}

export async function setPackAside(ctx: Context, packId: string): Promise<void> {
  const assets = await ctx.db
    .selectFrom("assets")
    .select("id")
    .where("pack_id", "=", packId)
    .where("status", "!=", "ignored")
    .execute();
  const ids = assets.map((asset) => asset.id);
  await setAssetStatus(ctx, ids, "ignored", { evidence: WITH_PACK });
  // Without it, a late sidecar could take back those that the import had set aside.
  await recordProvenance(ctx, "pack", [packId], ["status"]);
  await refreshPackStatus(ctx, packId);
}

/**
 * Takes back what was set aside with the pack, or else what somebody set aside, or else all. What
 * the import set aside stays the import's when a person accepted it.
 */
export async function takePackBack(ctx: Context, packId: string): Promise<void> {
  const all = await ctx.db
    .selectFrom("assets")
    .leftJoin("provenance", (join) =>
      join
        .onRef("provenance.entity_id", "=", "assets.id")
        .on("provenance.entity", "=", "asset")
        .on("provenance.field", "=", "status"),
    )
    .select(["assets.id", "provenance.source", "provenance.actor", "provenance.evidence"])
    .where("assets.pack_id", "=", packId)
    .where("assets.status", "=", "ignored")
    .execute();
  const withPack = all.filter((asset) => asset.evidence === WITH_PACK);
  const bySomebody = all.filter(
    ({ source, actor }) =>
      source !== null && (source !== IMPORTER.source || actor !== IMPORTER.name),
  );
  const chosen = [withPack, bySomebody, all].find((assets) => assets.length > 0) ?? [];
  await setAssetStatus(
    ctx,
    chosen.map((asset) => asset.id),
    "imported",
  );
  await dropProvenance(ctx, "pack", packId, "status");
  await refreshPackStatus(ctx, packId);
}
