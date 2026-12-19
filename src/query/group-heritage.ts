import type { Context } from "../context.ts";
import { inChunks } from "./chunks.ts";
import { copyProvenance, markAccepted } from "./fields.ts";
import { type LicenseState, setAssetLicense } from "./licenses.ts";
import { getPackLicensing, lowestStatus, type PackStatus } from "./packs.ts";
import { type PackAsset, setAssetStatus } from "./regroup.ts";

// What an asset takes over from the assets that its files come from, whether a sidecar or a person
// put them together (spec §5.4 and §6.3).

const LICENSE_STATES: readonly LicenseState[] = ["unknown", "proposed", "confirmed"];

/** A license with the state that goes with it. `id` is null when nothing is assigned. */
export interface AppliedLicense {
  readonly id: string | null;
  readonly state: string;
  /** The copy of the license that a person confirmed it with, when there was one. */
  readonly confirmedCopyId: string | null;
  /** True when a person chose or confirmed it. */
  readonly isDecided: boolean;
}

export async function getPackLicense(ctx: Context, packId: string): Promise<AppliedLicense> {
  const { licenseId, licenseState, confirmedCopyId, isLicenseDecided } = await getPackLicensing(
    ctx,
    packId,
  );
  return { id: licenseId, state: licenseState, confirmedCopyId, isDecided: isLicenseDecided };
}

/** Null for an asset that inherits the license of its pack. */
export function ownLicense(asset: PackAsset): AppliedLicense | null {
  if (asset.licenseId === null) return null;
  return {
    id: asset.licenseId,
    state: asset.licenseState ?? "unknown",
    confirmedCopyId: asset.confirmedCopyId,
    isDecided: isDecided(asset, "license"),
  };
}

/**
 * The license that applies to an asset. It is its own when set, otherwise that of its pack (spec
 * §7), about which a person can have decided for the asset too.
 */
export function licenseOfAsset(asset: PackAsset, pack: AppliedLicense): AppliedLicense {
  const isSettled = pack.isDecided || isDecided(asset, "license");
  return ownLicense(asset) ?? { ...pack, isDecided: isSettled };
}

/** True when a person wrote or accepted the value of a field. */
export function isDecided(asset: PackAsset, field: string): boolean {
  return asset.written.get(field)?.isDecided === true;
}

/** The asset that a group becomes, and the ones that its files come from, at least one. */
export interface Heir {
  readonly assetId: string;
  readonly origins: readonly PackAsset[];
}

/**
 * Gives a group the lowest status among the assets that its files came from (spec §6.3), so that
 * no file counts as analyzed or reviewed because of another one. `current` is the status that the
 * asset has now, and `derived` the one that its files get when nobody has set any. Says whether
 * the group has to be reviewed again.
 */
export async function carryStatus(
  importer: Context,
  { assetId, origins }: Heir,
  { current, derived }: { readonly current: PackStatus; readonly derived: PackStatus },
): Promise<boolean> {
  const { status, from } = combineStatus(origins, derived);
  if (status !== current) await setAssetStatus(importer, [assetId], status);
  if (from && from.id !== assetId && (status !== current || from.written.has("status"))) {
    const owner = { entity: "asset", id: from.id } as const;
    await copyProvenance(importer, owner, assetId, "status");
  }
  return status !== "reviewed" && origins.some((origin) => origin.status === "reviewed");
}

/** `from` is the asset that the status came from, or null when the importer derived it. */
function combineStatus(
  origins: readonly PackAsset[],
  derived: PackStatus,
): { readonly status: PackStatus; readonly from: PackAsset | null } {
  if (!origins.some((origin) => origin.written.has("status"))) {
    return { status: derived, from: null };
  }
  const status = lowestStatus(origins.map((origin) => origin.status));
  const sources = origins.filter((origin) => origin.status === status);
  // A group is only protected as a person's work when all of it is.
  const from = sources.find((origin) => !isDecided(origin, "status")) ?? sources[0] ?? null;
  return { status, from };
}

/**
 * Lets the license of files follow them into their new asset. All of them are under the same one,
 * and its state is the lowest among them, because nobody confirmed it for the others (AC-S11). It
 * is stored on the asset when any of them had it there, since the pack's own can change later.
 * `existing` is the asset as it was, or null for a new one. Says whether the license has to be
 * confirmed again.
 */
export async function carryLicense(
  importer: Context,
  { assetId, origins }: Heir,
  existing: PackAsset | null,
  pack: { readonly id: string; readonly license: AppliedLicense },
): Promise<boolean> {
  const licenseOf = (asset: PackAsset): AppliedLicense => licenseOfAsset(asset, pack.license);
  const first = origins.find((origin) => ownLicense(origin) !== null);
  if (!first?.licenseId) {
    // The files stay with the license of the pack when a person took one of them back to it.
    const settled = origins.find((origin) => isDecided(origin, "license"));
    if (settled && settled.id !== assetId) {
      await copyProvenance(importer, { entity: "asset", id: settled.id }, assetId, "license");
    }
    return false;
  }
  const states = new Set(origins.map((origin) => licenseOf(origin).state));
  const state = LICENSE_STATES.find((candidate) => states.has(candidate)) ?? "unknown";
  // A person's choice stays protected, also when the state it had is gone.
  const decided = origins.find((origin) => licenseOf(origin).isDecided);
  const confirmed = origins.find((origin) => licenseOf(origin).state === "confirmed");
  // The record of who confirmed it comes from the same place as the copy that they saw.
  const source =
    state === "confirmed"
      ? await findWeakestConfirmation(importer, origins, licenseOf)
      : (decided ?? confirmed ?? first);
  const copyId = state === "confirmed" ? licenseOf(source).confirmedCopyId : null;
  if (
    existing?.licenseId !== first.licenseId ||
    existing.licenseState !== state ||
    existing.confirmedCopyId !== copyId
  ) {
    await setAssetLicense(importer, assetId, first.licenseId, state, copyId);
  }
  const owner =
    ownLicense(source) || isDecided(source, "license")
      ? ({ entity: "asset", id: source.id } as const)
      : ({ entity: "pack", id: pack.id } as const);
  if (owner.id !== assetId) await copyProvenance(importer, owner, assetId, "license");
  if (state === "confirmed" || !confirmed) return false;
  // Only a person can confirm a license, so it was accepted even if the record does not say so.
  if (!decided) await markAccepted(importer, assetId, "license");
  return true;
}

/**
 * The asset whose license was confirmed without a copy, or else with the oldest one. Nobody
 * confirmed all of the files with a newer text (AC-L31). Among equals, one with a person's record.
 */
async function findWeakestConfirmation(
  ctx: Context,
  origins: readonly PackAsset[],
  licenseOf: (asset: PackAsset) => AppliedLicense,
): Promise<PackAsset> {
  const copyIds = new Set(origins.map((origin) => licenseOf(origin).confirmedCopyId));
  const oldest = copyIds.has(null) ? null : await findOldestCopy(ctx, [...copyIds]);
  const weakest = origins.filter((origin) => licenseOf(origin).confirmedCopyId === oldest);
  const source = weakest.find((origin) => licenseOf(origin).isDecided) ?? weakest[0];
  if (!source) throw new Error("A group has no asset that its license comes from.");
  return source;
}

async function findOldestCopy(
  ctx: Context,
  ids: readonly (string | null)[],
): Promise<string | null> {
  if (ids.length <= 1) return ids[0] ?? null;
  const found: { readonly id: string; readonly taken_at: string }[] = [];
  for (const chunk of inChunks(ids)) {
    const rows = ctx.db.selectFrom("license_copies").select(["id", "taken_at"]);
    found.push(...(await rows.where("id", "in", chunk).execute()));
  }
  const ageOf = (copy: (typeof found)[number]) => `${copy.taken_at} ${copy.id}`;
  return found.reduce((a, b) => (ageOf(b) < ageOf(a) ? b : a)).id;
}
