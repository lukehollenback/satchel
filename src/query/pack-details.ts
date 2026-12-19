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
import { NotFoundError } from "./errors.ts";
import type { LicenseState } from "./licenses.ts";
import { listPackDocuments, NO_DOCUMENTS, type PackDocuments } from "./pack-documents.ts";
import type { PackStatus } from "./packs.ts";
import { openPolicy, type PolicyResult } from "./policy-judge.ts";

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
  /** The result of the pack's own license for the policy that was asked for. */
  readonly policy: PolicyResult | null;
  readonly entitlement: EntitlementView | null;
  readonly tags: readonly TagView[];
  readonly provenance: readonly ProvenanceView[];
  readonly archives: readonly PackArchiveView[];
}

export async function getPack(ctx: Context, id: string, policyId?: string): Promise<PackDetails> {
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
  const policy = policyId === undefined ? null : await openPolicy(ctx, policyId);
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
    policy: policy && {
      id: policy.id,
      name: policy.name,
      blockedBy: policy.judge.judge(pack.license_id, pack.license_state),
    },
    entitlement: await loadEntitlement(ctx, pack.entitlement_id),
    tags: await listPackTags(ctx, id),
    provenance: await listProvenance(ctx, "pack", id),
    archives: await listPackArchives(ctx, id),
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
