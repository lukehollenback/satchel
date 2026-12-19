import type { Context } from "../context.ts";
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
import { NotFoundError } from "./errors.ts";
import { type InboxItem, readNotices } from "./inbox.ts";
import type { LicenseState } from "./licenses.ts";
import { listPackDocuments, NO_DOCUMENTS, type PackDocuments } from "./pack-documents.ts";
import type { PackStatus } from "./packs.ts";

export interface EntitlementView {
  readonly store: string | null;
  readonly account: string | null;
  readonly orderRef: string | null;
  readonly purchasedAt: string | null;
  readonly seats: number | null;
  readonly receipt: string | null;
  readonly notes: string | null;
}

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
  readonly vendor: string | null;
  readonly sourceUrl: string | null;
  readonly version: string | null;
  readonly status: PackStatus;
  readonly collection: { readonly id: string; readonly name: string } | null;
  /** Those that a search can find. */
  readonly assets: number;
  readonly files: number;
  readonly license: AppliedLicenseView | null;
  readonly hasLicenseCopy: boolean | null;
  readonly entitlement: EntitlementView | null;
  readonly tags: readonly TagView[];
  readonly provenance: readonly ProvenanceView[];
  readonly archives: readonly PackArchiveView[];
  /** An edit names this one, see `editRevisionOf`. */
  readonly editRevision: string;
  /** Its own and those of its license (spec §11.1). */
  readonly notices: readonly InboxItem[];
}

export async function getPack(ctx: Context, id: string): Promise<PackDetails> {
  const pack = await ctx.db
    .selectFrom("packs")
    .leftJoin("collections", "collections.id", "packs.collection_id")
    .select(["packs.name", "packs.description", "packs.vendor", "packs.version", "packs.status"])
    .select(["packs.source_url", "packs.license_id", "packs.license_state", "packs.entitlement_id"])
    .select(["collections.id as collectionId", "collections.name as collectionName"])
    .where("packs.id", "=", id)
    .executeTakeFirst();
  if (!pack) throw new NotFoundError("pack", id);
  const { collectionId, collectionName } = pack;
  const license = await loadAppliedLicense(
    ctx,
    pack.license_id,
    pack.license_state as LicenseState,
  );
  const tags = await listPackTags(ctx, id);
  return {
    id,
    name: pack.name,
    description: pack.description,
    vendor: pack.vendor,
    sourceUrl: pack.source_url,
    version: pack.version,
    status: pack.status as PackStatus,
    collection: collectionId === null ? null : { id: collectionId, name: collectionName ?? "" },
    assets: (await countPackAssets(ctx, id)).assets,
    files: await countPackFiles(ctx, id),
    license,
    hasLicenseCopy: license?.hasCopy ?? null,
    // It is kept without a license, and shows again when the pack gets one (spec §7).
    entitlement: await loadEntitlement(ctx, pack.license_id && pack.entitlement_id),
    tags,
    provenance: await listProvenance(ctx, "pack", id),
    archives: await listPackArchives(ctx, id),
    editRevision: editRevisionOf({
      name: pack.name,
      vendor: pack.vendor,
      collection: collectionName,
      description: pack.description,
      sourceUrl: pack.source_url,
      version: pack.version,
      tags: ownTagNames(tags),
      licenseId: pack.license_id,
      isIgnored: pack.status === "ignored",
    }),
    notices: (await readNotices(ctx)).ofPack(id),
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

async function loadEntitlement(
  { db }: Context,
  id: string | null,
): Promise<EntitlementView | null> {
  if (id === null) return null;
  return db
    .selectFrom("entitlements")
    .select(["store", "account", "order_ref as orderRef", "purchased_at as purchasedAt"])
    .select(["seats", "receipt", "notes"])
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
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
