import type { Context } from "../context.ts";
import { inSnapshot } from "../db/database.ts";
import type { ArchiveKind, ArchiveState } from "./archives.ts";
import { countPackAssets } from "./assets.ts";
import {
  type AppliedLicenseView,
  listPackTags,
  listProvenance,
  loadAppliedLicense,
  type ProvenanceView,
  type TagView,
} from "./detail-parts.ts";
import { editRevisionOf, ownTagNames } from "./edit-forms.ts";
import { type EntitlementView, loadEntitlement } from "./entitlements.ts";
import { NotFoundError } from "./errors.ts";
import { type InboxItem, type Notices, readNotices } from "./inbox.ts";
import type { LicenseState } from "./licenses.ts";
import { type Named, toNamed } from "./named.ts";
import { listPackDocuments, NO_DOCUMENTS, type PackDocuments } from "./pack-documents.ts";
import type { PackStatus } from "./packs.ts";
import { openPolicy, type PolicyResult } from "./policy-judge.ts";

export interface PackArchiveView {
  readonly id: string;
  /** Relative to `downloads/`. */
  readonly path: string;
  readonly kind: ArchiveKind;
  readonly size: number;
  readonly state: ArchiveState;
}

/** Everything that the page of one pack shows, except for its assets. */
export interface PackDetails extends PackDocuments {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly vendor: Named | null;
  readonly sourceUrl: string | null;
  readonly version: string | null;
  readonly status: PackStatus;
  readonly collection: Named | null;
  /** Those that a search can find. */
  readonly assets: number;
  readonly files: number;
  readonly license: AppliedLicenseView | null;
  readonly hasLicenseCopy: boolean | null;
  /** The result of the pack's own license for the policy that was asked for. */
  readonly policy: PolicyResult | null;
  readonly entitlement: EntitlementView | null;
  readonly tags: readonly TagView[];
  readonly provenance: readonly ProvenanceView[];
  readonly archives: readonly PackArchiveView[];
  /** An edit names this one, see `editRevisionOf`. */
  readonly editRevision: string;
  /** A review names this one, see `packs.revision`. */
  readonly reviewRevision: string;
  /** Its own and those of its license (spec §11.1). */
  readonly notices: readonly InboxItem[];
}

/** All of it is from one moment, except for the notices, as in `getAsset`. */
export async function getPack(ctx: Context, id: string, policyId?: string): Promise<PackDetails> {
  const notices = await readNotices(ctx);
  return inSnapshot(ctx, (tx) => readPack(tx, id, notices, policyId));
}

async function readPack(
  ctx: Context,
  id: string,
  notices: Notices,
  policyId?: string,
): Promise<PackDetails> {
  const pack = await ctx.db
    .selectFrom("packs")
    .leftJoin("collections", "collections.id", "packs.collection_id")
    .leftJoin("vendors", "vendors.id", "packs.vendor_id")
    .select(["packs.name", "packs.description", "packs.version", "packs.status"])
    .select(["packs.source_url", "packs.license_id", "packs.license_state", "packs.entitlement_id"])
    .select("packs.revision")
    .select(["collections.id as collectionId", "collections.name as collectionName"])
    .select(["vendors.id as vendorId", "vendors.name as vendorName"])
    .where("packs.id", "=", id)
    .executeTakeFirst();
  if (!pack) throw new NotFoundError("pack", id);
  const vendor = toNamed(pack.vendorId, pack.vendorName);
  const collection = toNamed(pack.collectionId, pack.collectionName);
  const license = await loadAppliedLicense(
    ctx,
    pack.license_id,
    pack.license_state as LicenseState,
  );
  const policy = policyId === undefined ? null : await openPolicy(ctx, policyId);
  const tags = await listPackTags(ctx, id);
  return {
    id,
    name: pack.name,
    description: pack.description,
    vendor,
    sourceUrl: pack.source_url,
    version: pack.version,
    status: pack.status as PackStatus,
    collection,
    assets: (await countPackAssets(ctx, id)).assets,
    files: await countPackFiles(ctx, id),
    license,
    hasLicenseCopy: license?.hasCopy ?? null,
    policy: policy && {
      id: policy.id,
      name: policy.name,
      blockedBy: policy.judge.judge(pack.license_id, pack.license_state),
    },
    // It is kept without a license, and shows again when the pack gets one (spec §7).
    entitlement: await loadEntitlement(ctx, pack.license_id && pack.entitlement_id),
    tags,
    provenance: await listProvenance(ctx, "pack", id),
    archives: await listPackArchives(ctx, id),
    editRevision: editRevisionOf({
      name: pack.name,
      vendor: pack.vendorName,
      collection: pack.collectionName,
      description: pack.description,
      sourceUrl: pack.source_url,
      version: pack.version,
      tags: ownTagNames(tags),
      licenseId: pack.license_id,
      isIgnored: pack.status === "ignored",
    }),
    reviewRevision: String(pack.revision),
    notices: notices.ofPack(id),
    ...((await listPackDocuments(ctx, [id])).get(id) ?? NO_DOCUMENTS),
  };
}

async function countPackFiles({ db }: Context, packId: string): Promise<number> {
  const { total } = await db
    .selectFrom("files")
    .select((eb) => eb.fn.countAll<number>().as("total"))
    .where("pack_id", "=", packId)
    .executeTakeFirstOrThrow();
  return total;
}

async function listPackArchives(
  { db }: Context,
  packId: string,
): Promise<readonly PackArchiveView[]> {
  const rows = await db
    .selectFrom("archives")
    .select(["id", "path", "kind", "size", "state"])
    .where("pack_id", "=", packId)
    .orderBy("id")
    .execute();
  return rows.map((row) => ({
    ...row,
    kind: row.kind as ArchiveKind,
    state: row.state as ArchiveState,
  }));
}
