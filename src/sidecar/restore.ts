import { assertHuman, type Context, IMPORTER } from "../context.ts";
import { packNameOf } from "../plan-assets.ts";
import { getImportTarget, type ImportTarget } from "../query/archives.ts";
import { setSidecarEvidence } from "../query/assets.ts";
import { inChunks } from "../query/chunks.ts";
import {
  type AssetRecord,
  type EntitlementRecord,
  type LicenseChoice,
  type LicenseRecord,
  type PackRecord,
  readPackRecord,
  type ValueRecord,
} from "../query/pack-record.ts";
import { writePackRecord } from "../query/pack-record-write.ts";
import { lowestStatus, type PackStatus, raiseStatus, refreshPackStatus } from "../query/packs.ts";
import { listPackFiles } from "../query/regroup.ts";
import { withDetails } from "./references.ts";
import { planGroups, type RestoredGroup } from "./restore-groups.ts";
import { type ChangedLicense, type LicenseFile, LicenseRestore } from "./restore-licenses.ts";
import { Statements } from "./restore-statements.ts";
import { type Sidecar, SidecarError, type SidecarPack } from "./schema.ts";

/** What a restore did. */
export interface Restored {
  readonly packId: string;
  /** The pack as it was. */
  readonly before: PackRecord;
  /** Every license of the library that the sidecar names, as it was. */
  readonly licenses: ReadonlyMap<string, LicenseRecord>;
  /** Those that got other terms or details. */
  readonly changedLicenses: ReadonlyMap<string, ChangedLicense>;
  /** Other packs in which a license is not confirmed any more. */
  readonly loweredPacks: readonly string[];
}

/**
 * Makes an imported pack what its sidecar says, with all that only a person can say (spec §6.4).
 * Whoever asks has to be a person who trusts the sidecar. Call it in a transaction. The search
 * index is up to the caller, because a restore that is only foretold needs none.
 */
export async function restoreSidecar(
  ctx: Context,
  archiveId: string,
  sidecar: Sidecar,
): Promise<Restored> {
  assertHuman(ctx, "restore a sidecar");
  const target = await getImportTarget(ctx, archiveId);
  const { packId } = target;
  const before = await readPackRecord(ctx, packId);
  const files = await findNamedFiles(ctx, packId, sidecar);
  const licenses = new LicenseRestore(ctx, packId, sidecar, files);
  await writePackRecord(ctx, before, await planPack(ctx, target, sidecar, before, licenses));
  await refreshPackStatus(ctx, packId);
  if (sidecar.pack.license) {
    const { url } = withDetails(sidecar.licenses, sidecar.pack.license);
    if (url) await setSidecarEvidence(ctx, packId, url);
  }
  return {
    packId,
    before,
    licenses: licenses.known,
    changedLicenses: licenses.changed,
    loweredPacks: [...licenses.lowered].sort(),
  };
}

/** The files of the pack that saved copies of its licenses are. */
async function findNamedFiles(
  { db }: Context,
  packId: string,
  { licenses, pack, assets }: Sidecar,
): Promise<ReadonlyMap<string, LicenseFile>> {
  const mentions = [pack, ...(assets ?? [])].flatMap(({ license }) => license ?? []);
  const copies = [...(licenses ?? []), ...mentions].flatMap((license) => license.copies ?? []);
  const files = new Map<string, LicenseFile>();
  for (const chunk of inChunks([...new Set(copies.flatMap((copy) => copy.file ?? []))])) {
    const rows = await db
      .selectFrom("files")
      .select(["id", "rel_path", "sha256"])
      .where("pack_id", "=", packId)
      .where("rel_path", "in", chunk)
      .execute();
    for (const { rel_path, ...file } of rows) files.set(rel_path, file);
  }
  return files;
}

/** Works out what the pack has to become, and takes over its licenses on the way. */
async function planPack(
  ctx: Context,
  target: ImportTarget,
  sidecar: Sidecar,
  before: PackRecord,
  licenses: LicenseRestore,
): Promise<PackRecord> {
  const { pack } = sidecar;
  const now = ctx.now().toISOString();
  const says = new Statements(sidecar, now);
  // All of them first, because one can change the terms of another one.
  for (const { license } of [pack, ...(sidecar.assets ?? [])]) {
    if (license) await licenses.take(license);
  }
  const bought = pack.entitlement?.license ?? pack.license;
  const boughtId = bought ? await licenses.take(bought) : before.license?.id;

  const restoreChoice = async (
    described: Parameters<Statements["isEmptied"]>[0] & Pick<SidecarPack, "license">,
    current: LicenseChoice | null,
  ): Promise<LicenseChoice | null> => {
    if (described.license) return licenses.choose(described.license);
    return says.isEmptied(described, "license") ? null : licenses.keep(current);
  };

  const groups = planGroups(
    sidecar,
    before,
    await listPackFiles(ctx, before.id),
    packNameOf(target),
  );
  const assets: AssetRecord[] = [];
  for (const group of groups) {
    const current = continueAsset(group, before, now);
    const { heir, files, primaryPath, entry } = group;
    const own = { id: heir?.id ?? ctx.newId(), files, primaryPath };
    const described = entry?.asset ?? { files: [] };
    const { status } = described;
    const given = entry === null ? null : described;
    const values = given ? says.valuesOf(given, current.values) : current.values;
    const provenance = new Map(
      given ? says.provenanceOf(given, current.provenance) : current.provenance,
    );
    if (!status && pack.status && !sidecar.complete && values.status !== "ignored") {
      // A status on the pack is one on each of its assets that is not ignored (spec §3).
      const raised = raiseStatus(values.status as PackStatus, pack.status);
      if (raised !== values.status) {
        values.status = raised;
        const origin = says.originOf(pack, "status");
        if (origin) provenance.set("status", origin);
      }
    }
    assets.push({
      ...own,
      values,
      provenance,
      tags: given ? says.tagsOf(given, current.tags) : current.tags,
      license: given ? await restoreChoice(given, current.license) : licenses.keep(current.license),
      isGroupedByPerson: given?.grouped_by
        ? true
        : current.isGroupedByPerson && !(given && sidecar.complete),
    });
  }
  return {
    id: before.id,
    values: says.valuesOf(pack, before.values),
    tags: says.tagsOf(pack, before.tags),
    license: await restoreChoice(pack, before.license),
    entitlement: findEntitlement(ctx, pack, says, before.entitlement, boughtId),
    provenance: says.provenanceOf(pack, before.provenance),
    assets,
    licenses: before.licenses,
  };
}

function findEntitlement(
  ctx: Context,
  pack: SidecarPack,
  says: Statements,
  before: EntitlementRecord | null,
  licenseId: string | undefined,
): EntitlementRecord | null {
  const given = pack.entitlement;
  if (!given || !(says.isComplete || Object.values(given).some(Boolean)))
    return says.isEmptied(pack, "entitlement") ? null : before;
  if (licenseId === undefined) {
    throw new SidecarError("The sidecar has an entitlement and no license that it is for.");
  }
  return {
    id: before?.id ?? ctx.newId(),
    licenseId,
    store: given.store || null,
    account: given.account || null,
    order_ref: given.order_ref || null,
    purchased_at: given.purchased_at || null,
    seats: given.seats ?? null,
    receipt: given.receipt || null,
    notes: given.notes || null,
  };
}

const STATES = ["unknown", "proposed", "confirmed"] as const;

type Inherited = Pick<
  AssetRecord,
  "values" | "provenance" | "tags" | "license" | "isGroupedByPerson"
>;

/**
 * What the files of a group bring along, before the sidecar says anything about them. One that gets
 * other files has the lowest status and the weakest state of a license among them, because nobody
 * looked at the others (AC-S11), and its first name and kind are derived again.
 */
function continueAsset(
  { origins, draft, primaryPath }: RestoredGroup,
  pack: PackRecord,
  now: string,
): Inherited & { values: Record<string, string | null> } {
  const [origin] = origins;
  const values = { ...origin.values };
  const provenance = new Map(origin.provenance);
  // Nobody chose the file that is the main one now.
  if (primaryPath !== origin.primaryPath) provenance.delete("primary_file");
  if (draft === null) return { ...origin, values, provenance };

  const take = (field: string, from: AssetRecord): void => {
    const record = from.provenance.get(field);
    if (record) provenance.set(field, record);
    else provenance.delete(field);
  };
  for (const field of ["name", "kind"] as const) {
    if (!isDerived(provenance.get(field))) continue;
    values[field] = draft[field];
    provenance.set(field, derivedAt(now));
  }
  const status = lowestStatus(origins.map((asset) => asset.values.status as PackStatus));
  values.status = status;
  const least = origins.find((asset) => asset.values.status === status);
  if (least) take("status", least);
  else provenance.set("status", derivedAt(now));

  const stateOf = (asset: AssetRecord): number =>
    STATES.indexOf((asset.license ?? pack.license)?.state ?? "unknown");
  const weakest = origins.reduce((a, b) => (stateOf(b) < stateOf(a) ? b : a));
  take("license", weakest);
  return {
    values,
    provenance,
    tags: origin.tags,
    license: weakest.license,
    isGroupedByPerson: false,
  };
}

const isDerived = (record: ValueRecord | undefined): boolean =>
  record === undefined ||
  (record.source === IMPORTER.source && record.actor === IMPORTER.name && !record.acceptedAt);

const derivedAt = (now: string): ValueRecord => ({
  source: IMPORTER.source,
  actor: IMPORTER.name,
  confidence: null,
  evidence: null,
  setAt: now,
  acceptedAt: null,
});
