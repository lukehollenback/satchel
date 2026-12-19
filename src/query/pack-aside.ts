import type { Context } from "../context.ts";
import { dropProvenance, recordProvenance } from "./fields.ts";
import { refreshPackStatus } from "./packs.ts";
import { listPackAssets, setAssetStatus } from "./regroup.ts";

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

/** Takes back what was set aside with the pack, or else what somebody set aside, or else all. */
export async function takePackBack(ctx: Context, packId: string): Promise<void> {
  const marked = await ctx.db
    .selectFrom("provenance")
    .innerJoin("assets", "assets.id", "provenance.entity_id")
    .select("assets.id")
    .where("assets.pack_id", "=", packId)
    .where("assets.status", "=", "ignored")
    .where("provenance.entity", "=", "asset")
    .where("provenance.field", "=", "status")
    .where("provenance.evidence", "=", WITH_PACK)
    .execute();
  let chosen: readonly { readonly id: string }[] = marked;
  if (chosen.length === 0) {
    const all = await listPackAssets(ctx, packId);
    const bySomebody = all.filter((asset) => asset.written.has("status"));
    chosen = bySomebody.length > 0 ? bySomebody : all;
  }
  await setAssetStatus(
    ctx,
    chosen.map((asset) => asset.id),
    "imported",
  );
  await dropProvenance(ctx, "pack", packId, "status");
  await refreshPackStatus(ctx, packId);
}
