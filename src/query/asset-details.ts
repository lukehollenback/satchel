import type { Context } from "../context.ts";
import { inSnapshot } from "../db/database.ts";
import { type AssetCard, loadCards } from "./asset-cards.ts";
import { loadWholeAssets } from "./asset-revision.ts";
import {
  type AppliedLicenseView,
  listAssetTags,
  listProvenance,
  loadAppliedLicense,
  type ProvenanceView,
  type TagView,
} from "./detail-parts.ts";
import { editRevisionOf, ownTagNames } from "./edit-forms.ts";
import { NotFoundError } from "./errors.ts";
import { type InboxItem, type Notices, readNotices } from "./inbox.ts";
import { type Named, toNamed } from "./named.ts";
import type { PackStatus } from "./packs.ts";
import { openPolicy, type PolicyResult } from "./policy-judge.ts";

export interface AssetFileView {
  readonly id: string;
  /** Relative to the pack. */
  readonly path: string;
  readonly size: number;
  readonly mime: string | null;
  readonly width: number | null;
  readonly height: number | null;
  readonly durationMs: number | null;
  readonly frameCount: number | null;
  readonly frameIndex: number | null;
  readonly form: string | null;
  readonly isPrimary: boolean;
  /** Whether the last look at the disk did not find it. */
  readonly isMissing: boolean;
}

/** Everything that the page of one asset shows. */
export interface AssetDetails extends AssetCard {
  readonly packName: string;
  readonly description: string | null;
  readonly style: string | null;
  readonly status: PackStatus;
  readonly license: AppliedLicenseView | null;
  /** The result for the policy that was asked for. */
  readonly policy: PolicyResult | null;
  /** Those of its pack. */
  readonly vendor: Named | null;
  readonly collection: Named | null;
  /** Whether the license is the asset's own and not its pack's. */
  readonly hasOwnLicense: boolean;
  readonly tags: readonly TagView[];
  readonly provenance: readonly ProvenanceView[];
  /** The primary file first, then frames in their order, then the others by path. */
  readonly files: readonly AssetFileView[];
  /** A split and a merge name the one that the person saw, see `WholeAsset`. */
  readonly revision: string;
  /** An edit names this one, see `editRevisionOf`. */
  readonly editRevision: string;
  /** Its own, and then those of its pack and of its license (spec §11.1). */
  readonly notices: readonly InboxItem[];
}

/**
 * All of it is from one moment, so that the revision is about what is shown. Only the notices are
 * those of the Inbox as it was read last, because reading it for each asset would take too long.
 */
export async function getAsset(ctx: Context, id: string, policyId?: string): Promise<AssetDetails> {
  const notices = await readNotices(ctx);
  return inSnapshot(ctx, (tx) => readAsset(tx, id, notices, policyId));
}

async function readAsset(
  ctx: Context,
  id: string,
  notices: Notices,
  policyId?: string,
): Promise<AssetDetails> {
  const asset = await ctx.db
    .selectFrom("assets")
    .innerJoin("packs", "packs.id", "assets.pack_id")
    .leftJoin("vendors", "vendors.id", "packs.vendor_id")
    .leftJoin("collections", "collections.id", "packs.collection_id")
    .select(["vendors.id as vendorId", "vendors.name as vendorName"])
    .select(["collections.id as collectionId", "collections.name as collectionName"])
    .select(["packs.name as packName", "assets.description", "assets.style", "assets.status"])
    .select(["assets.primary_file_id", "assets.license_id", "packs.license_id as packLicenseId"])
    .where("assets.id", "=", id)
    .executeTakeFirst();
  const policy = policyId === undefined ? null : await openPolicy(ctx, policyId);
  const [card] = await loadCards(ctx, [{ id }], notices, policy);
  const whole = (await loadWholeAssets(ctx, [id])).get(id);
  if (!asset || !card || !whole) throw new NotFoundError("asset", id);
  const licenseId = asset.license_id ?? asset.packLicenseId;
  const tags = await listAssetTags(ctx, id, card.packId);
  return {
    ...card,
    packName: asset.packName,
    vendor: toNamed(asset.vendorId, asset.vendorName),
    collection: toNamed(asset.collectionId, asset.collectionName),
    description: asset.description,
    style: asset.style,
    status: asset.status as PackStatus,
    license: await loadAppliedLicense(ctx, licenseId, card.licenseState),
    policy: policy && { id: policy.id, name: policy.name, blockedBy: card.blockedBy ?? [] },
    hasOwnLicense: asset.license_id !== null,
    tags,
    provenance: await listProvenance(ctx, "asset", id),
    files: await listAssetFiles(ctx, id, asset.primary_file_id),
    revision: whole.revision,
    editRevision: editRevisionOf({
      name: card.name,
      kind: card.kind,
      description: asset.description,
      style: asset.style,
      tags: ownTagNames(tags),
      licenseId: asset.license_id,
      primaryFileId: asset.primary_file_id,
      isIgnored: asset.status === "ignored",
    }),
    notices: notices.ofAsset({
      packId: card.packId,
      licenseId,
      licenseState: card.licenseState,
      isFileMissing: card.hasNotice,
    }),
  };
}

async function listAssetFiles(
  { db }: Context,
  assetId: string,
  primaryId: string | null,
): Promise<readonly AssetFileView[]> {
  const rows = await db
    .selectFrom("files")
    .select(["id", "rel_path as path", "size", "mime", "width", "height", "form", "missing"])
    .select(["duration_ms as durationMs", "frame_count as frameCount"])
    .select("frame_index as frameIndex")
    .where("asset_id", "=", assetId)
    .orderBy((eb) => eb("id", "=", primaryId), "desc")
    .orderBy((eb) => eb("frame_index", "is", null))
    .orderBy("frame_index")
    .orderBy("rel_path")
    .execute();
  return rows.map(({ missing, ...file }) => ({
    ...file,
    isPrimary: file.id === primaryId,
    isMissing: missing === 1,
  }));
}
