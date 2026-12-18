import { type Context, withActor } from "../context.ts";
import { inTransaction } from "../db/database.ts";
import { packNameOf } from "../plan-assets.ts";
import { getImportTarget, type ImportTarget } from "../query/archives.ts";
import { setSidecarEvidence } from "../query/assets.ts";
import { assignCollection } from "../query/collections.ts";
import { listProtectedFields, recordProvenance, writeFields } from "../query/fields.ts";
import {
  type AppliedLicense,
  getPackLicense,
  isDecided,
  ownLicense,
} from "../query/group-heritage.ts";
import {
  fillFromPack,
  NO_LICENSE_FILES,
  type PackLicenseFindings,
} from "../query/license-copies.ts";
import { enqueueNewLicenseCopies, type PageReading } from "../query/license-copy-jobs.ts";
import {
  ensureLicense,
  listLicenseNames,
  setAssetLicense,
  setPackEntitlement,
  setPackLicense,
} from "../query/licenses.ts";
import { getPackLicensing, raiseStatus, refreshPackStatus } from "../query/packs.ts";
import {
  listPackAssets,
  listPackFiles,
  type PackAsset,
  type PackFile,
  setAssetStatus,
  setPrimaryFile,
} from "../query/regroup.ts";
import { refreshPackSearch } from "../query/search-index.ts";
import { replaceTags, type TagAssignment } from "../query/tags.ts";
import { entryLabel, type MatchedEntry, type MatchedSidecar, matchEntries } from "./match.ts";
import { isHeldByPerson, PackContents } from "./pack-contents.ts";
import { regroup } from "./regroup.ts";
import type { Sidecar, SidecarLicense, SidecarPack, SidecarProvenance } from "./schema.ts";
import { capUntrustedClaims } from "./trust.ts";

/** What applying a sidecar did. Each entry was applied, ignored, or has no file in the pack. */
export interface SidecarReport {
  /** Entries that describe an asset now. */
  readonly matchedEntries: number;
  readonly unmatchedPaths: readonly string[];
  readonly ambiguousPaths: readonly string[];
  /**
   * The first path of each entry that lost to another one, that spans different licenses, or that
   * would change what a person split or merged.
   */
  readonly ignoredEntries: readonly string[];
  readonly licenseConflicts: readonly string[];
  readonly warnings: readonly string[];
}

const DEFAULT_PROVENANCE: SidecarProvenance = { source: "importer", actor: "sidecar" };

/** A context that acts as whoever the sidecar names, and how sure they were. */
interface Author {
  readonly ctx: Context;
  readonly confidence: number | null;
  readonly origin: { readonly confidence?: number };
}

function authorOf(ctx: Context, provenance: SidecarProvenance): Author {
  const { source, actor, confidence = null } = provenance;
  return {
    ctx: withActor(ctx, { source, name: actor }),
    confidence,
    origin: confidence === null ? {} : { confidence },
  };
}

/**
 * Applies a sidecar to a pack whose files are cataloged (spec §6). An import calls it after it
 * wrote the plain rows, and a late sidecar comes through here too, so both give the same library
 * (AC-S2). It is one transaction, or a part of the caller's. Claims of a person's authority are
 * always lowered. `licenseFiles` is what the pack's own license files offer to the license that the
 * sidecar gives it.
 */
export async function applySidecar(
  ctx: Context,
  archiveId: string,
  sidecar: Sidecar,
  reading: PageReading,
  licenseFiles: PackLicenseFindings = NO_LICENSE_FILES,
): Promise<SidecarReport> {
  const capped = capUntrustedClaims(sidecar);
  return inTransaction(ctx, async (tx) => {
    const author = authorOf(tx, capped.provenance ?? DEFAULT_PROVENANCE);
    const target = await getImportTarget(tx, archiveId);
    const { packId } = target;
    const licenses = new LicenseShelf();
    const warnings = [
      ...checkArchive(capped, target),
      ...(await describePack(author, packId, capped.pack, licenses)),
    ];
    // The pack's license is settled first, because most files are under it.
    const packLicense = await getPackLicense(tx, packId);
    if (capped.pack.license) {
      const licenseId = await licenses.idOf(author.ctx, capped.pack.license);
      if (packLicense.id === licenseId) await fillFromPack(tx, packId, licenseId, licenseFiles);
    }
    const contents = await PackContents.load(author.ctx, packId, packLicense);
    if (contents.files.length === 0) {
      throw new Error(`The archive "${archiveId}" is not imported yet.`);
    }
    const matched = matchEntries(
      capped,
      contents.files.map((file) => file.path),
      {
        licenseAt: (path) => contents.licenseOf(contents.assetOf(path)).id,
        groupByPersonAt: (path) => contents.groupByPersonAt(path),
      },
    );
    warnings.push(...(await explainRefusals(tx, matched, contents)), ...explainKept(matched));
    const pack = { packId, firstName: packNameOf(target) };
    warnings.push(...(await regroup(author.ctx, pack, contents, matched)));

    const entries = await findEntries(author.ctx, packId, matched);
    warnings.push(
      ...(await describeAssets(author, capped, entries, contents.packLicense, licenses, packId)),
      ...licenses.warnings(),
    );
    await enqueueNewLicenseCopies(tx, { packId }, reading);
    await refreshPackStatus(author.ctx, target.packId);
    await refreshPackSearch(author.ctx, target.packId);
    const report: SidecarReport = {
      matchedEntries: entries.byAsset.size,
      unmatchedPaths: matched.unmatched,
      ambiguousPaths: matched.ambiguous,
      ignoredEntries: [...matched.ignored, ...entries.ignored],
      licenseConflicts: licenses.conflicts(),
      warnings,
    };
    await author.ctx.events.record(author.ctx, {
      type: "sidecar.applied",
      entity: "pack",
      entityId: target.packId,
      payload: { entries: capped.assets?.length ?? 0, matched: report.matchedEntries },
    });
    return report;
  });
}

function checkArchive({ archive }: Sidecar, target: ImportTarget): readonly string[] {
  if (!archive.sha256 || archive.sha256.toLowerCase() === target.sha256) return [];
  return ["The sidecar was made for a different archive, because the sha256 in it does not match."];
}

/** Says why entries were not applied that would have moved files to another license (AC-S10). */
async function explainRefusals(
  ctx: Context,
  { refused }: MatchedSidecar,
  contents: PackContents,
): Promise<readonly string[]> {
  if (refused.length === 0) return [];
  const licensesOf = (entry: MatchedEntry): readonly (string | null)[] => [
    ...new Set(contents.assetsOf(entry.files).map((asset) => contents.licenseOf(asset).id)),
  ];
  const ids = new Set(refused.flatMap(licensesOf).filter((id) => id !== null));
  const names = await listLicenseNames(ctx, [...ids]);
  return refused.map((entry) => {
    const found = licensesOf(entry).map((id) =>
      id === null ? "no license" : `"${names.get(id)}"`,
    );
    const more = found.length > 2 ? ` and ${found.length - 2} more` : "";
    return `The files of the entry "${entryLabel(entry)}" were not grouped, because they are under different licenses: ${found.slice(0, 2).join(" and ")}${more}.`;
  });
}

/** Says why entries were not applied that would have changed what a person grouped (AC-S16). */
function explainKept({ kept }: MatchedSidecar): readonly string[] {
  return kept.map(
    (entry) =>
      `The entry "${entryLabel(entry)}" was not applied, because a person split or merged the asset of one of its files.`,
  );
}

/** The licenses that one sidecar names, each looked up once however many assets have it. */
class LicenseShelf {
  readonly #ids = new Map<string, string>();
  readonly #conflicts = new Set<string>();
  readonly #warnings = new Set<string>();

  async idOf(ctx: Context, license: SidecarLicense): Promise<string> {
    const key = JSON.stringify(license);
    const known = this.#ids.get(key);
    if (known !== undefined) return known;
    const { licenseId, conflicts, warnings } = await ensureLicense(ctx, license);
    this.#ids.set(key, licenseId);
    for (const conflict of conflicts) this.#conflicts.add(conflict);
    for (const warning of warnings) this.#warnings.add(warning);
    return licenseId;
  }

  conflicts(): readonly string[] {
    return [...this.#conflicts];
  }

  warnings(): readonly string[] {
    return [...this.#warnings];
  }
}

/** A license that is assigned counts as proposed, whatever else the sidecar says (spec §7). */
function stateOf(license: SidecarLicense): "proposed" | "confirmed" {
  return license.state === "confirmed" ? "confirmed" : "proposed";
}

/** The given fields that say something. One that is null, empty or absent does not (spec §6). */
function statedFields<K extends string>(
  values: Readonly<Partial<Record<K, string | null | undefined>>>,
  fields: readonly K[],
): Record<string, string> {
  return Object.fromEntries(
    fields.flatMap((field) => (values[field] ? [[field, values[field] as string]] : [])),
  );
}

async function describePack(
  { ctx, confidence, origin }: Author,
  packId: string,
  pack: SidecarPack,
  licenses: LicenseShelf,
): Promise<readonly string[]> {
  const fields = statedFields(pack, ["name", "description", "vendor", "source_url", "version"]);
  await writeFields(ctx, "pack", packId, fields, origin);
  const locked = await listProtectedFields(ctx, "pack", packId);
  if (pack.collection && !locked.has("collection")) {
    await assignCollection(ctx, packId, pack.collection);
    await recordProvenance(ctx, "pack", [packId], ["collection"], origin);
  }
  if (pack.tags?.length) {
    const { source } = ctx.actor;
    await replaceTags(ctx, "pack", [{ id: packId, tags: pack.tags, source, confidence }]);
  }

  const warnings: string[] = [];
  const current = await getPackLicensing(ctx, packId);
  let { licenseId } = current;
  if (pack.license) {
    const wantedId = await licenses.idOf(ctx, pack.license);
    if (pack.license.url) await setSidecarEvidence(ctx, packId, pack.license.url);
    if (current.licenseState !== "confirmed" && !current.isLicenseDecided) {
      licenseId = wantedId;
      await setPackLicense(ctx, packId, wantedId, stateOf(pack.license));
      await recordProvenance(ctx, "pack", [packId], ["license"], origin);
    } else if (licenseId !== wantedId) {
      warnings.push("The pack keeps its license, because a person chose or confirmed it.");
    }
  }
  if (pack.entitlement && Object.values(pack.entitlement).some(Boolean)) {
    if (!pack.license || licenseId !== (await licenses.idOf(ctx, pack.license))) {
      warnings.push(
        "The entitlement was left out, because it needs a license and the pack does not have the one in the sidecar.",
      );
    } else if (current.entitlementId === null || current.hasImportedEntitlement) {
      await setPackEntitlement(ctx, packId, licenseId, pack.entitlement, current.entitlementId);
      await recordProvenance(ctx, "pack", [packId], ["entitlement"], origin);
    }
  }
  return warnings;
}

interface AssetEntries {
  readonly byAsset: ReadonlyMap<string, MatchedEntry>;
  readonly ignored: readonly string[];
}

/**
 * Finds the one entry that describes each asset. A group's own entry does, or else the entry for
 * the asset's first file, and others for the same asset are ignored (spec §6.1).
 */
async function findEntries(
  ctx: Context,
  packId: string,
  matched: MatchedSidecar,
): Promise<AssetEntries> {
  const files = await listPackFiles(ctx, packId);
  const assetAt = new Map(files.map((file) => [file.path, file.assetId]));
  const byAsset = new Map(
    [...matched.groups, ...matched.wholeAssets].map((entry) => [
      assetAt.get(entry.files[0] ?? "") ?? "",
      entry,
    ]),
  );
  const ignored: string[] = [];
  for (const file of files) {
    const entry = matched.descriptions.get(file.path);
    if (!entry) continue;
    if (byAsset.has(file.assetId)) ignored.push(entryLabel(entry));
    else byAsset.set(file.assetId, entry);
  }
  return { byAsset, ignored };
}

async function describeAssets(
  packAuthor: Author,
  { pack }: Sidecar,
  { byAsset }: AssetEntries,
  packLicense: AppliedLicense,
  licenses: LicenseShelf,
  packId: string,
): Promise<readonly string[]> {
  const files = new Map((await listPackFiles(packAuthor.ctx, packId)).map((f) => [f.path, f]));
  const warnings: string[] = [];
  const tags: TagAssignment[] = [];
  const statuses = new StatusChanges();
  for (const asset of await listPackAssets(packAuthor.ctx, packId)) {
    const entry = byAsset.get(asset.id);
    const author = entry?.asset.provenance
      ? authorOf(packAuthor.ctx, entry.asset.provenance)
      : packAuthor;
    if (entry) {
      warnings.push(...(await describeAsset(author, asset, entry, files, packLicense, licenses)));
      if (entry.asset.tags?.length) {
        const { source } = author.ctx.actor;
        const { confidence } = author;
        tags.push({ id: asset.id, tags: entry.asset.tags, source, confidence });
      }
    }
    if (isDecided(asset, "status")) continue;
    if (entry?.asset.status) {
      statuses.add(author, asset, entry.asset.status);
    } else if (pack.status && asset.status !== "ignored") {
      // A status on the pack is one on each of its assets that is not ignored (spec §3).
      statuses.add(packAuthor, asset, pack.status);
    }
  }
  await replaceTags(packAuthor.ctx, "asset", tags);
  await statuses.write();
  return warnings;
}

async function describeAsset(
  { ctx, origin }: Author,
  current: PackAsset,
  { asset, primary }: MatchedEntry,
  files: ReadonlyMap<string, PackFile>,
  packLicense: AppliedLicense,
  licenses: LicenseShelf,
): Promise<readonly string[]> {
  const fields = statedFields(asset, ["name", "kind", "description", "style"]);
  if (Object.keys(fields).length > 0) await writeFields(ctx, "asset", current.id, fields, origin);
  const primaryFile = files.get(primary ?? "");
  // The main file is a part of what a person decided about the files (AC-S16).
  if (primaryFile && !primaryFile.isPrimary && !current.isGroupedByPerson)
    await setPrimaryFile(ctx, current.id, primaryFile.id);
  if (!asset.license) return [];
  const licenseId = await licenses.idOf(ctx, asset.license);
  // An asset without a license of its own would otherwise leave the one a person chose for its pack.
  const applied = ownLicense(current) ?? packLicense;
  if (isHeldByPerson(applied)) {
    if (applied.id === licenseId) return [];
    return [
      `The asset of "${asset.files[0]}" keeps its license, because a person chose or confirmed it.`,
    ];
  }
  await setAssetLicense(ctx, current.id, licenseId, stateOf(asset.license));
  await recordProvenance(ctx, "asset", [current.id], ["license"], origin);
  return [];
}

type Status = NonNullable<SidecarPack["status"]>;

/** Collects status changes, so that thousands of assets take a few statements. */
class StatusChanges {
  readonly #batches = new Map<string, { author: Author; status: Status; ids: string[] }>();

  add(author: Author, asset: PackAsset, wanted: Status): void {
    const status = raiseStatus(asset.status, wanted) as Status;
    if (status === asset.status) return;
    const key = JSON.stringify([author.ctx.actor, author.confidence, status]);
    const batch = this.#batches.get(key) ?? { author, status, ids: [] };
    batch.ids.push(asset.id);
    this.#batches.set(key, batch);
  }

  async write(): Promise<void> {
    for (const { author, status, ids } of this.#batches.values()) {
      await setAssetStatus(author.ctx, ids, status, author.origin);
    }
  }
}
