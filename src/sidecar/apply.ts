import { type Context, withActor } from "../context.ts";
import { inTransaction } from "../db/database.ts";
import { packNameOf } from "../plan-assets.ts";
import { getImportTarget, type ImportTarget } from "../query/archives.ts";
import { setSidecarEvidence } from "../query/assets.ts";
import {
  type FieldOrigin,
  findDecided,
  listProtectedFields,
  recordProvenance,
  writeFields,
} from "../query/fields.ts";
import {
  type AppliedLicense,
  getPackLicense,
  isDecided,
  licenseOfAsset,
} from "../query/group-heritage.ts";
import {
  fillFromPack,
  NO_LICENSE_FILES,
  type PackLicenseFindings,
} from "../query/license-copies.ts";
import { enqueueNewLicenseCopies, type PageReading } from "../query/license-copy-jobs.ts";
import { isLocalCopyOf } from "../query/license-local-copy.ts";
import {
  ensureLicense,
  listLicenseNames,
  setAssetLicense,
  setPackEntitlement,
  setPackLicense,
} from "../query/licenses.ts";
import { assignPackGroup, PACK_GROUP_KINDS } from "../query/pack-groups.ts";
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
import {
  entryLabel,
  isGroup,
  type MatchedEntry,
  type MatchedSidecar,
  matchEntries,
} from "./match.ts";
import { isHeldByPerson, PackContents } from "./pack-contents.ts";
import {
  type Described,
  defaultProvenance,
  isForOtherArchive,
  provenanceOf,
  withDetails,
} from "./references.ts";
import { regroup } from "./regroup.ts";
import type {
  Sidecar,
  SidecarAsset,
  SidecarField,
  SidecarLicense,
  SidecarPack,
  SidecarProvenance,
} from "./schema.ts";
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

/** A context that acts as whoever the sidecar names, and how sure they were. */
interface Author {
  readonly ctx: Context;
  readonly confidence: number | null;
  readonly origin: FieldOrigin;
}

/** Who wrote what a sidecar says. The same author is the same object. */
class Authors {
  /** Who wrote what names nobody. */
  readonly usual: Author;
  readonly #ctx: Context;
  readonly #sidecar: Sidecar;
  readonly #known = new Map<SidecarProvenance, Author>();

  constructor(ctx: Context, sidecar: Sidecar) {
    this.#ctx = ctx;
    this.#sidecar = sidecar;
    this.usual = this.#authorOf(defaultProvenance(sidecar));
  }

  /** Who wrote a field of the pack or of an entry. */
  of(described: Described | undefined, field: SidecarField): Author {
    if (!described) return this.usual;
    const provenance = provenanceOf(this.#sidecar, described, field);
    return provenance === null ? this.usual : this.#authorOf(provenance);
  }

  #authorOf(provenance: SidecarProvenance): Author {
    const known = this.#known.get(provenance);
    if (known) return known;
    const { source, actor } = provenance;
    const confidence = provenance.confidence ?? null;
    const evidence = provenance.evidence || null;
    const author = {
      ctx: withActor(this.#ctx, { source, name: actor }),
      confidence,
      origin: {
        ...(confidence !== null && { confidence }),
        ...(evidence !== null && { evidence }),
      },
    };
    this.#known.set(provenance, author);
    return author;
  }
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
    const authors = new Authors(tx, capped);
    const author = authors.usual;
    const target = await getImportTarget(tx, archiveId);
    const { packId } = target;
    const licenses = new LicenseShelf(capped);
    const warnings = [
      ...checkArchive(capped, target),
      ...(await describePack(authors, packId, capped.pack, licenses)),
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
    const pack = { packId, firstName: packNameOf(target) };
    warnings.push(...(await regroup(author.ctx, pack, contents, matched)));

    const entries = await findEntries(author.ctx, packId, matched);
    const licensing = new EntryLicensing(capped, matched, contents.packLicense, licenses, authors);
    warnings.push(
      ...(await describeAssets(authors, capped, entries, licensing, packId)),
      ...(await explainRefusals(author.ctx, matched, contents, licensing)),
      ...(await explainKept(author.ctx, matched, licensing)),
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

function checkArchive(sidecar: Sidecar, target: ImportTarget): readonly string[] {
  if (!isForOtherArchive(sidecar, target)) return [];
  return ["The sidecar was made for another archive, because its sha256 does not match."];
}

/** Says why entries were not applied that would have moved files to another license (AC-S10). */
async function explainRefusals(
  ctx: Context,
  { refused }: MatchedSidecar,
  contents: PackContents,
  licensing: EntryLicensing,
): Promise<readonly string[]> {
  if (refused.length === 0) return [];
  const licensesOf = (entry: MatchedEntry): readonly (string | null)[] => [
    ...new Set(contents.assetsOf(entry.files).map((asset) => contents.licenseOf(asset).id)),
  ];
  const ids = new Set(refused.flatMap(licensesOf).filter((id) => id !== null));
  const names = await listLicenseNames(ctx, [...ids]);
  const warnings: string[] = [];
  for (const entry of refused) {
    const found = licensesOf(entry).map((id) =>
      id === null ? "no license" : `"${names.get(id)}"`,
    );
    const more = found.length > 2 ? ` and ${found.length - 2} more` : "";
    const reason = `The files of "${entryLabel(entry)}" were not grouped, because they have different licenses: ${found.slice(0, 2).join(" and ")}${more}.`;
    warnings.push(reason + (await licensing.explain(ctx, entry)));
  }
  return warnings;
}

/** Says why entries were not applied that would have changed what a person grouped (AC-S16). */
async function explainKept(
  ctx: Context,
  { kept }: MatchedSidecar,
  licensing: EntryLicensing,
): Promise<readonly string[]> {
  const warnings: string[] = [];
  for (const entry of kept) {
    const reason = `The entry "${entryLabel(entry)}" was not applied, because a person split or merged one of its assets.`;
    warnings.push(reason + (await licensing.explain(ctx, entry)));
  }
  return warnings;
}

/** The licenses that one sidecar names, each looked up once however many assets have it. */
class LicenseShelf {
  readonly #details: Sidecar["licenses"];
  readonly #ids = new Map<string, string>();
  readonly #conflicts = new Set<string>();
  readonly #warnings = new Set<string>();
  readonly #names = new Map<string, string>();
  readonly #copies = new Map<string, boolean>();

  constructor({ licenses }: Sidecar) {
    this.#details = licenses;
  }

  /** The license with everything that the sidecar says about it. */
  describe(license: SidecarLicense): SidecarLicense {
    return withDetails(this.#details, license);
  }

  async idOf(ctx: Context, license: SidecarLicense): Promise<string> {
    const key = JSON.stringify(license);
    const known = this.#ids.get(key);
    if (known !== undefined) return known;
    const { licenseId, conflicts, warnings } = await ensureLicense(ctx, this.describe(license));
    this.#ids.set(key, licenseId);
    for (const conflict of conflicts) this.#conflicts.add(conflict);
    for (const warning of warnings) this.#warnings.add(warning);
    return licenseId;
  }

  /**
   * The license that this means for something that has `presentId`. The local copy of a curated
   * license stays, because the sidecar cannot know that a person edited it (spec §6.4).
   */
  async idFor(ctx: Context, license: SidecarLicense, presentId: string | null): Promise<string> {
    const wantedId = await this.idOf(ctx, license);
    if (presentId === null || presentId === wantedId) return wantedId;
    const key = `${presentId} ${wantedId}`;
    const isCopy = this.#copies.get(key) ?? (await isLocalCopyOf(ctx, presentId, wantedId));
    this.#copies.set(key, isCopy);
    return isCopy ? presentId : wantedId;
  }

  /** The name that the license has in the library, which can be another one than in the sidecar. */
  async nameOf(ctx: Context, id: string): Promise<string> {
    const known = this.#names.get(id);
    if (known !== undefined) return known;
    const name = (await listLicenseNames(ctx, [id])).get(id);
    if (name === undefined) throw new Error(`The license "${id}" is missing.`);
    this.#names.set(id, name);
    return name;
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

/** Writes what is stated about the fields, each as whoever wrote it. */
async function writeStated<K extends SidecarField>(
  authors: Authors,
  entity: "pack" | "asset",
  id: string,
  described: Described & Readonly<Partial<Record<K, string | null | undefined>>>,
  fields: readonly K[],
): Promise<void> {
  const stated = Object.entries(statedFields(described, fields));
  for (const [{ ctx, origin }, own] of Map.groupBy(stated, ([field]) =>
    authors.of(described, field as K),
  )) {
    await writeFields(ctx, entity, id, Object.fromEntries(own), origin);
  }
}

/** The tags of a pack or an entry, with who gave each. */
function tagsOf(
  authors: Authors,
  id: string,
  described: Pick<SidecarAsset, "tags" | "tag_sources"> & Described,
): readonly TagAssignment[] {
  const { tags, tag_sources } = described;
  if (!tags?.length) return [];
  const usual = authors.of(described, "tags");
  const others = new Map((tag_sources ?? []).map((given) => [given.tag, given]));
  return [
    {
      id,
      tags: tags.filter((tag) => !others.has(tag)),
      source: usual.ctx.actor.source,
      confidence: usual.confidence,
    },
    ...tags.flatMap((tag): TagAssignment[] => {
      const given = others.get(tag);
      if (!given) return [];
      return [{ id, tags: [tag], source: given.source, confidence: given.confidence ?? null }];
    }),
  ];
}

async function describePack(
  authors: Authors,
  packId: string,
  pack: SidecarPack,
  licenses: LicenseShelf,
): Promise<readonly string[]> {
  const { ctx } = authors.usual;
  await writeStated(authors, "pack", packId, pack, [
    "name",
    "description",
    "source_url",
    "version",
  ]);
  const locked = await listProtectedFields(ctx, "pack", packId);
  const record = (field: SidecarField): Promise<void> => {
    const author = authors.of(pack, field);
    return recordProvenance(author.ctx, "pack", [packId], [field], author.origin);
  };
  for (const kind of PACK_GROUP_KINDS) {
    const name = pack[kind];
    if (!name || locked.has(kind)) continue;
    await assignPackGroup(ctx, kind, packId, name);
    await record(kind);
  }
  await replaceTags(ctx, "pack", tagsOf(authors, packId, pack));

  const warnings: string[] = [];
  const current = await getPackLicensing(ctx, packId);
  let { licenseId } = current;
  if (pack.license) {
    const wantedId = await licenses.idFor(ctx, pack.license, licenseId);
    const { url } = licenses.describe(pack.license);
    if (url) await setSidecarEvidence(ctx, packId, url);
    if (current.licenseState !== "confirmed" && !current.isLicenseDecided) {
      licenseId = wantedId;
      await setPackLicense(ctx, packId, wantedId, stateOf(pack.license));
      await record("license");
    } else if (licenseId !== wantedId) {
      warnings.push(
        licenseId === null
          ? "The pack stays without a license, because a person took it away."
          : "The pack keeps its license, because a person chose or confirmed it.",
      );
    }
  }
  if (pack.entitlement && Object.values(pack.entitlement).some(Boolean)) {
    const { license } = pack.entitlement;
    const bought = license ?? pack.license;
    const boughtId = bought && (await licenses.idFor(ctx, bought, licenseId));
    if (!boughtId || (!license && licenseId !== boughtId)) {
      warnings.push("The entitlement was left out, because the pack does not have its license.");
    } else if (!current.isEntitlementDecided) {
      await setPackEntitlement(ctx, packId, boughtId, pack.entitlement, current.entitlementId);
      await record("entitlement");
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
  authors: Authors,
  { pack }: Sidecar,
  { byAsset }: AssetEntries,
  licensing: EntryLicensing,
  packId: string,
): Promise<readonly string[]> {
  const { ctx } = authors.usual;
  const allFiles = await listPackFiles(ctx, packId);
  const files = new Map(allFiles.map((file) => [file.path, file]));
  const filesByAsset = Map.groupBy(allFiles, (file) => file.assetId);
  const warnings: string[] = [];
  const tags: TagAssignment[] = [];
  const statuses = new StatusChanges();
  const isSetAside = (await findDecided(ctx, "pack", [packId], "status")).size > 0;
  for (const asset of await listPackAssets(ctx, packId)) {
    const entry = byAsset.get(asset.id);
    const paths = (filesByAsset.get(asset.id) ?? []).map((file) => file.path);
    warnings.push(...(await licensing.apply(asset, paths, entry)));
    if (entry) {
      await describeAsset(authors, asset, entry, files);
      tags.push(...tagsOf(authors, asset.id, entry.asset));
    }
    if (isSetAside) continue;
    if (isDecided(asset, "status") && !isRaise(asset, entry?.asset.status ?? pack.status)) {
      continue;
    }
    if (entry?.asset.status) {
      statuses.add(authors.of(entry.asset, "status"), asset, entry.asset.status);
    } else if (pack.status && asset.status !== "ignored") {
      // A status on the pack is one on each of its assets that is not ignored (spec §3).
      statuses.add(authors.of(pack, "status"), asset, pack.status);
    }
  }
  await replaceTags(ctx, "asset", tags);
  await statuses.write();
  return warnings;
}

/**
 * What a person took back, or accepted as it was, is not set aside by others. They may still work
 * on it, which raises its status.
 */
function isRaise(asset: PackAsset, wanted: Status | null | undefined): boolean {
  return asset.status !== "ignored" && wanted !== "ignored";
}

async function describeAsset(
  authors: Authors,
  current: PackAsset,
  { asset, primary }: MatchedEntry,
  files: ReadonlyMap<string, PackFile>,
): Promise<void> {
  await writeStated(authors, "asset", current.id, asset, ["name", "kind", "description", "style"]);
  const primaryFile = files.get(primary ?? "");
  // The main file is a part of what a person decided about the files (AC-S16), or it was chosen by
  // itself (spec §3.1).
  const isSettled = current.isGroupedByPerson || isDecided(current, "primary_file");
  if (primaryFile && !isSettled) {
    const { ctx, origin } = authors.of(asset, "primary_file");
    if (!primaryFile.isPrimary) await setPrimaryFile(ctx, current.id, primaryFile.id);
    await recordProvenance(ctx, "asset", [current.id], ["primary_file"], origin);
  }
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

/** The license that an entry names. */
interface LicenseClaim {
  readonly entry: MatchedEntry;
  readonly license: SidecarLicense;
}

const claimsOf = (entry: MatchedEntry | undefined): readonly LicenseClaim[] =>
  entry?.asset.license ? [{ entry, license: entry.asset.license }] : [];

/** The reasons for which files do not get the license of an entry that is no group. */
const MISSED_REASONS = {
  decided: "because a person chose or confirmed another one",
  mixed: "because its asset has files that are not in the entry",
  earlier: "because an earlier entry gives them another one",
} as const;

/**
 * Gives assets the licenses of the entries (spec §6.3). An entry that is not applied as a group, for
 * different licenses or for what a person split or merged, still gives its license to each asset
 * whose files all belong to it.
 */
class EntryLicensing {
  readonly #packLicense: AppliedLicense;
  readonly #licenses: LicenseShelf;
  readonly #authors: Authors;
  /** Where each entry is in the sidecar. */
  readonly #order: ReadonlyMap<unknown, number>;
  readonly #beaten: ReadonlySet<MatchedEntry>;
  /** What the entries say about the license of each file that are not applied as a group. */
  readonly #claimsAt = new Map<string, (LicenseClaim & { files: ReadonlySet<string> })[]>();
  /** The license of each file after the sidecar, and whether a person stands behind it. */
  readonly #resultAt = new Map<string, FileLicense>();

  constructor(
    { assets }: Sidecar,
    { kept, refused, beaten }: MatchedSidecar,
    packLicense: AppliedLicense,
    licenses: LicenseShelf,
    authors: Authors,
  ) {
    this.#authors = authors;
    this.#packLicense = packLicense;
    this.#licenses = licenses;
    this.#order = new Map((assets ?? []).map((asset, index) => [asset, index]));
    this.#beaten = beaten;
    const ungrouped = [...kept, ...refused].filter((entry) => !beaten.has(entry));
    for (const named of ungrouped.flatMap(claimsOf)) {
      const claim = { ...named, files: new Set(named.entry.files) };
      for (const file of claim.files) {
        const claims = this.#claimsAt.get(file);
        if (claims) claims.push(claim);
        else this.#claimsAt.set(file, [claim]);
      }
    }
  }

  /** `own` is the entry that describes the asset. Returns what a person should know about it. */
  async apply(
    asset: PackAsset,
    paths: readonly string[],
    own: MatchedEntry | undefined,
  ): Promise<readonly string[]> {
    // An asset without a license of its own would otherwise leave the one a person chose for its pack.
    const applied = licenseOfAsset(asset, this.#packLicense);
    const isHeld = isHeldByPerson(applied);
    const source = this.#findSource(paths, own);
    const { ctx, origin } = this.#authors.of(source?.entry.asset, "license");
    const wantedId = source && (await this.#licenses.idFor(ctx, source.license, applied.id));
    const id = isHeld || wantedId === undefined ? applied.id : wantedId;
    if (this.#claimsAt.size > 0) {
      const result: FileLicense = { id, isHeld, assetPaths: paths };
      for (const path of paths) this.#resultAt.set(path, result);
    }
    if (source && wantedId !== undefined && !isHeld) {
      await setAssetLicense(ctx, asset.id, wantedId, stateOf(source.license));
      await recordProvenance(ctx, "asset", [asset.id], ["license"], origin);
    }

    if (!own?.asset.license) return [];
    if ((await this.#licenses.idFor(ctx, own.asset.license, id)) === id) return [];
    if (!source || isHeld) {
      return [
        `The asset of "${entryLabel(own)}" keeps its license, because a person chose or confirmed it.`,
      ];
    }
    return [
      `The license of the entry "${entryLabel(own)}" was left out, because the entry "${entryLabel(source.entry)}" gives its files another one.`,
    ];
  }

  /** The first group in the sidecar that gives the asset a license, or else its description. */
  #findSource(paths: readonly string[], own: MatchedEntry | undefined): LicenseClaim | undefined {
    const claims = this.#claimsAt.get(paths[0] ?? "") ?? [];
    const groups: LicenseClaim[] = claims.filter(({ files }) =>
      paths.every((path) => files.has(path)),
    );
    const described = claimsOf(own);
    if (own && isGroup(own)) groups.push(...described);
    const orderOf = ({ entry }: LicenseClaim) => this.#order.get(entry.asset) ?? 0;
    return groups.sort((a, b) => orderOf(a) - orderOf(b))[0] ?? described[0];
  }

  /**
   * Says what was done with the license of an entry that is no group, or nothing when it has none.
   * Call it after the license of every asset was applied.
   */
  async explain(ctx: Context, entry: MatchedEntry): Promise<string> {
    const license = entry.asset.license;
    if (!license) return "";
    if (this.#beaten.has(entry)) {
      return ` Its license "${license.name}" was left out, because an earlier entry has one of its files.`;
    }
    const id = await this.#licenses.idOf(ctx, license);
    const name = await this.#licenses.nameOf(ctx, id);
    const members = new Set(entry.files);
    const missed = new Map<keyof typeof MISSED_REASONS, string[]>();
    for (const file of entry.files) {
      const result = this.#resultAt.get(file);
      if (!result) throw new Error(`The license of "${file}" was not settled.`);
      if ((await this.#licenses.idFor(ctx, license, result.id)) === result.id) continue;
      const isMixed = !result.assetPaths.every((path) => members.has(path));
      const reason = result.isHeld ? "decided" : isMixed ? "mixed" : "earlier";
      const files = missed.get(reason);
      if (files) files.push(file);
      else missed.set(reason, [file]);
    }
    if (missed.size === 0) return ` Its license "${name}" applies to all of its files.`;
    const parts = [...missed].map(([reason, [first, ...others]]) => {
      const more = others.length > 0 ? ` and ${others.length} more` : "";
      return `to "${first}"${more}, ${MISSED_REASONS[reason]}`;
    });
    return ` Its license "${name}" was not given ${parts.join(", and not ")}.`;
  }
}

interface FileLicense {
  readonly id: string | null;
  readonly isHeld: boolean;
  /** All files of the asset that the file is in. */
  readonly assetPaths: readonly string[];
}
