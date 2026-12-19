import type { Context } from "../context.ts";
import type { AssetKind } from "../rules/kinds.ts";
import { listAssetTags, listPackTags, type TagView } from "./detail-parts.ts";
import { NotFoundError } from "./errors.ts";
import { revisionOf } from "./revision.ts";

// What the forms of an asset and a pack show, which is what a person can edit there (spec §3.1).

export interface AssetForm {
  readonly name: string;
  readonly kind: AssetKind;
  readonly description: string | null;
  readonly style: string | null;
  /** The names of its own tags. */
  readonly tags: readonly string[];
  /** Null when the license of the pack applies. */
  readonly licenseId: string | null;
  readonly primaryFileId: string | null;
  readonly isIgnored: boolean;
}

export interface PackForm {
  readonly name: string;
  /** Its name, as that of the collection. */
  readonly vendor: string | null;
  readonly collection: string | null;
  readonly description: string | null;
  readonly sourceUrl: string | null;
  readonly version: string | null;
  readonly tags: readonly string[];
  readonly licenseId: string | null;
  readonly isIgnored: boolean;
}

/**
 * Another one after each change of a value in the form, and after no other change. An edit names
 * the one that the person saw (AC-D7).
 */
export function editRevisionOf(form: AssetForm | PackForm): string {
  return revisionOf(Object.entries({ ...form, tags: [...form.tags].sort() }).sort());
}

/** Those that can be edited on an asset or a pack itself. */
export function ownTagNames(tags: readonly TagView[]): readonly string[] {
  return tags.filter((tag) => !tag.isFromPack).map((tag) => tag.name);
}

export async function loadAssetForm(
  ctx: Context,
  id: string,
): Promise<{ readonly packId: string; readonly form: AssetForm }> {
  const asset = await ctx.db
    .selectFrom("assets")
    .select(["pack_id", "name", "kind", "description", "style", "license_id", "status"])
    .select("primary_file_id")
    .where("id", "=", id)
    .executeTakeFirst();
  if (!asset) throw new NotFoundError("asset", id);
  const { pack_id: packId, name, kind, description, style } = asset;
  const form = {
    name,
    kind: kind as AssetKind,
    description,
    style,
    tags: ownTagNames(await listAssetTags(ctx, id, packId)),
    licenseId: asset.license_id,
    primaryFileId: asset.primary_file_id,
    isIgnored: asset.status === "ignored",
  };
  return { packId, form };
}

export async function loadPackForm(ctx: Context, id: string): Promise<PackForm> {
  const pack = await ctx.db
    .selectFrom("packs")
    .leftJoin("collections", "collections.id", "packs.collection_id")
    .leftJoin("vendors", "vendors.id", "packs.vendor_id")
    .select([
      "packs.name",
      "vendors.name as vendor",
      "packs.description",
      "packs.version",
      "packs.status",
    ])
    .select(["packs.source_url", "packs.license_id", "collections.name as collection"])
    .where("packs.id", "=", id)
    .executeTakeFirst();
  if (!pack) throw new NotFoundError("pack", id);
  const { name, vendor, collection, description, version } = pack;
  return {
    name,
    vendor,
    collection,
    description,
    sourceUrl: pack.source_url,
    version,
    tags: ownTagNames(await listPackTags(ctx, id)),
    licenseId: pack.license_id,
    isIgnored: pack.status === "ignored",
  };
}
