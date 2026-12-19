import { type Expression, sql } from "kysely";

import type { Context } from "../context.ts";
import type { AssetKind } from "../rules/kinds.ts";
import { sortNaturally } from "../rules/search-words.ts";
import { parseKeptFolders } from "./archives.ts";
import { inChunks } from "./chunks.ts";
import { LOST_CLAIMS_KEY, licenseCopyItemKey } from "./inbox-dismissals.ts";
import { type LicenseSummary, listLicenses } from "./license-admin.ts";
import { LICENSE_COPY_KEY } from "./license-copy-jobs.ts";
import { listUses, type StoredUse } from "./license-uses.ts";
import { type Named, toNamed } from "./named.ts";
import { revisionOf } from "./revision.ts";

const MAX_PATHS_NAMED = 3;

/** What a notice is about. */
export interface NoticeSubject {
  readonly id: string;
  /** The path of an archive, and otherwise the name. */
  readonly name: string;
  /** Null for everything but an asset. */
  readonly assetKind: AssetKind | null;
}

interface InboxItemBase {
  /** Stays the same for as long as the item is about the same thing. */
  readonly key: string;
  /** Changes when the thing does or happens again. A dismissal names the one that the person saw. */
  readonly fingerprint: string;
  readonly about: "license" | "pack" | "asset" | "archive";
  /** Null when it is about several. */
  readonly subject: NoticeSubject | null;
  readonly canDismiss: boolean;
}

/**
 * One thing that only a person can do (spec §11.1). Names, paths and reasons can come from an
 * untrusted archive, and are given as they are stored.
 */
export type InboxItem = InboxItemBase &
  (
    | {
        readonly type: "confirm-license";
        readonly license: LicenseSummary;
        /**
         * Packs in which the license is not confirmed everywhere, without ignored ones. This is the
         * number to show, because `license.packs` counts ignored packs too.
         */
        readonly packs: number;
        /** The name of that pack when there is only one. */
        readonly onlyPack: string | null;
      }
    | {
        readonly type: "choose-license";
        /** Null for all packs that name no vendor. */
        readonly vendor: Named | null;
        /** Only the one of the page in the details of a pack and of an asset. */
        readonly packs: readonly { readonly id: string; readonly name: string }[];
        /** How many packs it is about, also where `packs` has one of them. */
        readonly packCount: number;
      }
    | {
        readonly type: "license-copy";
        readonly licenseId: string;
        readonly name: string;
        readonly url: string;
        /** Why the page could not be saved, or null when that was not tried to the end. */
        readonly reason: string | null;
      }
    | {
        readonly type: "possible-update";
        readonly archiveId: string;
        readonly path: string;
        /** The pack in the library that the archive may be a new version of. */
        readonly packName: string;
        /** Both are null when an older version held the archive. */
        readonly sameFiles: number | null;
        readonly files: number | null;
      }
    | {
        readonly type: "failed-import";
        readonly archiveId: string;
        readonly path: string;
        readonly reason: string;
        /** Folders in the library that its imports left alone. They may be gone by now. */
        readonly keptFolders: readonly string[];
      }
    | {
        readonly type: "sidecar";
        readonly archiveId: string;
        readonly path: string;
        readonly problem: "changed" | "invalid" | "unmatched";
        readonly detail: string;
        /** How many of its paths do not fit, or null when that is not the problem. */
        readonly paths: number | null;
      }
    | {
        readonly type: "sidecar-claims";
        /** Only the one of the page in the details of a pack and of an asset. */
        readonly packs: readonly { readonly id: string; readonly name: string }[];
        /** How many packs it is about, also where `packs` has one of them. */
        readonly packCount: number;
      }
    | {
        readonly type: "file-missing";
        readonly packId: string;
        readonly files: number;
        readonly assets: number;
      }
    | {
        readonly type: "ready-for-review";
        /**
         * Only the one of the page in the details of a pack and of an asset. A review names the
         * `revision` of each, see `packs.revision`.
         */
        readonly packs: readonly {
          readonly id: string;
          readonly name: string;
          readonly revision: string;
        }[];
        /** How many packs it is about, also where `packs` has one of them. */
        readonly packCount: number;
      }
  );

/** An item with the pages that show it too (spec §11.1). */
export interface Notice {
  readonly item: InboxItem;
  readonly packIds: readonly string[];
  /** The license that it is about, or null. */
  readonly licenseId: string | null;
}

/** Everything that waits for a person in the order of the spec, also what was dismissed. */
export async function listAllNotices(ctx: Context): Promise<readonly Notice[]> {
  const uses = await listWantedUses(ctx);
  return [
    ...(await findLicensesToConfirm(ctx, uses)),
    ...(await findPacksWithoutLicense(ctx)),
    ...(await findMissingCopies(ctx, uses)),
    ...(await findPossibleUpdates(ctx)),
    ...(await findFailedImports(ctx)),
    ...(await findSidecarProblems(ctx)),
    ...(await findLostClaims(ctx)),
    ...(await findMissingFiles(ctx)),
    ...(await findPacksToReview(ctx)),
  ];
}

const aboutLicense = (id: string, name: string) =>
  ({ about: "license", subject: { id, name, assetKind: null } }) as const;

const aboutArchive = (id: string, path: string) =>
  ({ about: "archive", subject: { id, name: path, assetKind: null } }) as const;

/** About the pack if there is only one, and otherwise about several. */
function aboutPacks(packs: readonly { readonly id: string; readonly name: string }[]) {
  const [first] = packs;
  const subject = first && packs.length === 1 ? { ...nameOf(first), assetKind: null } : null;
  return { about: "pack", subject } as const;
}

const nameOf = ({ id, name }: { readonly id: string; readonly name: string }) => ({ id, name });

/** Which packs have which license, without those that were set aside as a whole (AC-U11). */
async function listWantedUses(ctx: Context): Promise<readonly StoredUse[]> {
  const rows = await ctx.db
    .selectFrom("packs")
    .select("id")
    .where("status", "=", "ignored")
    .execute();
  const ignored = new Set(rows.map((row) => row.id));
  return (await listUses(ctx)).filter((use) => !ignored.has(use.packId));
}

/** The packs in which a license is not confirmed everywhere, by the id of the license. */
function groupUnconfirmed(uses: readonly StoredUse[]): ReadonlyMap<string, readonly StoredUse[]> {
  return Map.groupBy(
    uses.filter((use) => use.state !== "confirmed"),
    (use) => use.licenseId,
  );
}

async function findLicensesToConfirm(
  ctx: Context,
  uses: readonly StoredUse[],
): Promise<readonly Notice[]> {
  const unconfirmed = groupUnconfirmed(uses);
  if (unconfirmed.size === 0) return [];
  return (await listLicenses(ctx)).flatMap((license): Notice[] => {
    const packs = unconfirmed.get(license.id) ?? [];
    const [first] = packs;
    if (!first) return [];
    const packIds = packs.map((use) => use.packId).sort();
    return [
      {
        item: {
          type: "confirm-license",
          key: `confirm-license:${license.id}`,
          fingerprint: revisionOf([license.revision, packIds]),
          ...aboutLicense(license.id, license.name),
          canDismiss: false,
          license,
          packs: packs.length,
          onlyPack: packs.length === 1 ? first.name : null,
        },
        packIds,
        licenseId: license.id,
      },
    ];
  });
}

/** A pack has to have its files, and one that was set aside as a whole needs nothing (AC-U11). */
async function findPacksWithoutLicense({ db }: Context): Promise<readonly Notice[]> {
  const rows = await db
    .selectFrom("packs")
    .leftJoin("vendors", "vendors.id", "packs.vendor_id")
    .select(["packs.id", "packs.name", "vendors.id as vendorId", "vendors.name as vendorName"])
    .where("packs.license_id", "is", null)
    .where("packs.status", "not in", ["staged", "ignored"])
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom("assets")
          .select("assets.id")
          .whereRef("assets.pack_id", "=", "packs.id")
          .where("assets.license_id", "is", null)
          .where("assets.status", "!=", "ignored"),
      ),
    )
    .orderBy("packs.id")
    .execute();
  const packs = sortNaturally(rows, (row) => row.name);
  const byVendor = Map.groupBy(packs, (row) => row.vendorId);
  const vendors = [...byVendor.values()].flatMap(([pack]) => {
    const vendor = pack ? toNamed(pack.vendorId, pack.vendorName) : null;
    return vendor === null ? [] : [vendor];
  });
  const sorted = sortNaturally(vendors, (vendor) => vendor.name);
  return [...sorted, null].flatMap((vendor): Notice[] => {
    const own = byVendor.get(vendor?.id ?? null);
    if (!own) return [];
    const packIds = own.map((pack) => pack.id).sort();
    return [
      {
        item: {
          type: "choose-license",
          // Nothing after the colon stands for no vendor.
          key: `choose-license:${vendor?.id ?? ""}`,
          fingerprint: revisionOf(packIds),
          ...aboutPacks(own),
          canDismiss: false,
          vendor,
          packs: own.map(nameOf),
          packCount: own.length,
        },
        packIds,
        licenseId: null,
      },
    ];
  });
}

/** Licenses that a pack has, with an address, no copy, and no job that may still save one. */
async function findMissingCopies(
  { db }: Context,
  uses: readonly StoredUse[],
): Promise<readonly Notice[]> {
  const used = Map.groupBy(uses, (use) => use.licenseId);
  const rows = await db
    .selectFrom("licenses")
    .leftJoin("license_copy_attempts as attempts", "attempts.license_id", "licenses.id")
    .select(["licenses.id", "licenses.name", "licenses.url", "attempts.state", "attempts.reason"])
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom("license_copies")
            .select("license_copies.id")
            .whereRef("license_copies.license_id", "=", "licenses.id"),
        ),
      ),
    )
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom("jobs")
            .select("jobs.id")
            .where("jobs.dedupe_key", "=", sql<string>`${LICENSE_COPY_KEY} || licenses.id`)
            // Written out, because SQLite uses the index of unfinished jobs only for these words.
            .where("jobs.state", "in", [sql.lit("queued"), sql.lit("running")]),
        ),
      ),
    )
    .execute();
  return sortNaturally(rows, (row) => row.name).flatMap(
    ({ id, name, url, state, reason }): Notice[] => {
      const packs = used.get(id);
      if (!url || !packs) return [];
      return [
        {
          item: {
            type: "license-copy",
            key: licenseCopyItemKey(id),
            // Satchel tries a page again by itself, so neither the time nor the reason is part of it.
            fingerprint: revisionOf([url, state]),
            ...aboutLicense(id, name),
            canDismiss: true,
            licenseId: id,
            name,
            url,
            reason,
          },
          packIds: packs.map((use) => use.packId),
          licenseId: id,
        },
      ];
    },
  );
}

async function findPossibleUpdates({ db }: Context): Promise<readonly Notice[]> {
  const rows = await db
    .selectFrom("archives")
    .innerJoin("packs", "packs.id", "archives.possible_update_of")
    .select([
      "archives.id as archiveId",
      "archives.path",
      "archives.sha256",
      "packs.id as packId",
      "packs.name as packName",
      "archives.held_same_files as sameFiles",
      "archives.held_files as files",
    ])
    .where("archives.state", "=", "held")
    .execute();
  return sortNaturally(rows, (row) => row.path).map(({ sha256, packId, ...row }) => ({
    item: {
      type: "possible-update",
      key: `possible-update:${row.archiveId}`,
      fingerprint: revisionOf([sha256, packId]),
      ...aboutPacks([{ id: packId, name: row.packName }]),
      canDismiss: false,
      ...row,
    },
    packIds: [packId],
    licenseId: null,
  }));
}

async function findFailedImports({ db }: Context): Promise<readonly Notice[]> {
  const rows = await db
    .selectFrom("archives")
    .innerJoin("packs", "packs.id", "archives.pack_id")
    .select([
      "archives.id",
      "archives.path",
      "archives.sha256",
      "archives.error",
      "archives.failed_at",
      "archives.kept_folders",
      "packs.id as packId",
      "packs.root_path",
    ])
    .where("archives.state", "=", "failed")
    .execute();
  return sortNaturally(rows, (row) => row.path).map((row) => {
    const reason = row.error ?? "";
    // A folder that could not be removed is still the pack's own, and its next import looks there.
    const keptFolders = [...new Set(parseKeptFolders(row.kept_folders))].filter(
      (folder) => folder !== row.root_path,
    );
    return {
      item: {
        type: "failed-import",
        key: `failed-import:${row.id}`,
        // Without the reason, because it can be said in other words (AC-U8).
        fingerprint: revisionOf([row.sha256, keptFolders, row.failed_at]),
        ...aboutArchive(row.id, row.path),
        canDismiss: true,
        archiveId: row.id,
        path: row.path,
        reason,
        keptFolders,
      },
      packIds: [row.packId],
      licenseId: null,
    };
  });
}

/**
 * Archives whose sidecar changed, cannot be used, or names files that were not found. An import
 * that is still to come reads the sidecar itself, and nothing reads that of an ignored archive.
 */
async function findSidecarProblems({ db }: Context): Promise<readonly Notice[]> {
  const rows = await db
    .selectFrom("archives")
    .select([
      "id",
      "path",
      "pack_id",
      "sidecar_pending",
      "sidecar_listed",
      "sidecar_noted_at",
      "sidecar_refused",
      "sidecar_error",
      // A sidecar can name very many paths, so only a few of them leave the database.
      (eb) => countReported(eb.ref("report"), "unmatchedPaths").as("unmatchedCount"),
      (eb) => firstReported(eb.ref("report"), "unmatchedPaths").as("unmatched"),
      (eb) => countReported(eb.ref("report"), "ambiguousPaths").as("ambiguousCount"),
      (eb) => firstReported(eb.ref("report"), "ambiguousPaths").as("ambiguous"),
    ])
    .where("state", "in", ["imported", "held"])
    .execute();
  return sortNaturally(rows, (row) => row.path).flatMap((row): Notice[] => {
    const item = (
      problem: "changed" | "invalid" | "unmatched",
      detail: string,
      content: string | null,
      mismatches: readonly Mismatch[] = [],
    ): Notice => ({
      item: {
        type: "sidecar",
        key: `sidecar:${row.id}`,
        // Never of the words for it, which can change without anything new (AC-U13).
        fingerprint: revisionOf([problem, content, mismatches, row.sidecar_noted_at]),
        ...aboutArchive(row.id, row.path),
        canDismiss: true,
        archiveId: row.id,
        path: row.path,
        problem,
        detail,
        paths: mismatches.length === 0 ? null : row.unmatchedCount + row.ambiguousCount,
      },
      packIds: row.pack_id === null ? [] : [row.pack_id],
      licenseId: null,
    });
    if (row.sidecar_pending === 1) {
      return [item("changed", "The sidecar changed after it was applied.", row.sidecar_listed)];
    }
    if (row.sidecar_error !== null) {
      return [item("invalid", row.sidecar_error, row.sidecar_refused)];
    }
    const unmatched: Mismatch = [row.unmatchedCount, JSON.parse(row.unmatched)];
    const ambiguous: Mismatch = [row.ambiguousCount, JSON.parse(row.ambiguous)];
    const detail = [
      namePaths("No file in the pack has these paths", unmatched),
      namePaths("These paths could mean several files", ambiguous),
    ].filter((text) => text !== null);
    if (detail.length === 0) return [];
    // An export changes the content, and that is no news. Applying a sidecar again is.
    return [item("unmatched", detail.join(" "), null, [unmatched, ambiguous])];
  });
}

/** How many paths do not fit in one way, and the first of them. */
type Mismatch = readonly [count: number, first: readonly string[]];

type ReportedPaths = "unmatchedPaths" | "ambiguousPaths";

/** How many paths the report of an import lists, also for an archive without one. */
function countReported(report: Expression<string | null>, list: ReportedPaths) {
  return sql<number>`coalesce(json_array_length(${report}, ${`$.sidecar.${list}`}), 0)`;
}

/** The first of these paths, as a JSON list. */
function firstReported(report: Expression<string | null>, list: ReportedPaths) {
  return sql<string>`(SELECT json_group_array(value) FROM (
    SELECT value FROM json_each(${report}, ${`$.sidecar.${list}`}) LIMIT ${MAX_PATHS_NAMED}
  ))`;
}

function namePaths(title: string, [count, first]: Mismatch): string | null {
  if (count === 0) return null;
  const names = first.map((path) => `"${path}"`);
  const more = count - names.length;
  return `${title}: ${names.join(", ")}${more > 0 ? ` and ${more} more` : ""}.`;
}

/**
 * Packs whose applied sidecar claims what only a person can say (AC-S22). One that waits, was
 * refused or is gone cannot be restored, and has a notice of its own when somebody can help it.
 */
async function findLostClaims({ db }: Context): Promise<readonly Notice[]> {
  const rows = await db
    .selectFrom("archives")
    .innerJoin("packs", "packs.id", "archives.pack_id")
    .select(["packs.id", "packs.name", "sidecar_claims_at as claimedAt"])
    .where("archives.state", "=", "imported")
    .where("sidecar_claims_at", "is not", null)
    .where("sidecar_path", "is not", null)
    .where("sidecar_pending", "=", 0)
    .where("sidecar_refused", "is", null)
    .execute();
  if (rows.length === 0) return [];
  const packs = sortNaturally(rows, (row) => row.name).map(nameOf);
  return [
    {
      item: {
        type: "sidecar-claims",
        key: LOST_CLAIMS_KEY,
        fingerprint: newestOf(rows.map((row) => row.claimedAt ?? "")),
        ...aboutPacks(packs),
        canDismiss: true,
        packs,
        packCount: packs.length,
      },
      packIds: packs.map((pack) => pack.id),
      licenseId: null,
    },
  ];
}

const newestOf = (times: readonly string[]): string => [...times].sort().at(-1) ?? "";

/**
 * Packs with files that are gone, apart from those of ignored assets (AC-U186). One index holds
 * only such files, so a library without any costs nothing here.
 */
async function findMissingFiles(ctx: Context): Promise<readonly Notice[]> {
  const { rows } = await sql<{
    packId: string;
    name: string;
    files: number;
    assets: number;
    /** One of the assets. */
    assetId: string;
    goneAt: string;
  }>`
    SELECT packs.id AS "packId", packs.name, sum(losses.files) AS files, count(*) AS assets,
      min(losses.asset_id) AS "assetId", max(losses.gone_at) AS "goneAt"
    FROM (
      SELECT pack_id, asset_id, count(*) AS files, max(gone_at) AS gone_at
      FROM files INDEXED BY files_missing WHERE missing = 1 GROUP BY pack_id, asset_id
    ) AS losses
    CROSS JOIN assets ON assets.id = losses.asset_id AND assets.status <> 'ignored'
    CROSS JOIN packs ON packs.id = losses.pack_id
    GROUP BY losses.pack_id
  `.execute(ctx.db);
  const single = await describeAssets(
    ctx,
    rows.filter((row) => row.assets === 1).map((row) => row.assetId),
  );
  return sortNaturally(rows, (row) => row.name).map(
    ({ packId, name, files, assets, assetId, goneAt }) => {
      const asset = assets === 1 ? single.get(assetId) : undefined;
      return {
        item: {
          type: "file-missing",
          key: `file-missing:${packId}`,
          fingerprint: goneAt,
          ...(asset
            ? ({ about: "asset", subject: asset } as const)
            : aboutPacks([{ id: packId, name }])),
          canDismiss: true,
          packId,
          files,
          assets,
        },
        packIds: [packId],
        licenseId: null,
      };
    },
  );
}

async function describeAssets(
  { db }: Context,
  ids: readonly string[],
): Promise<ReadonlyMap<string, NoticeSubject>> {
  const subjects = new Map<string, NoticeSubject>();
  for (const chunk of inChunks(ids)) {
    const rows = await db
      .selectFrom("assets")
      .select(["id", "name", "kind"])
      .where("id", "in", chunk)
      .execute();
    for (const { id, name, kind } of rows) {
      subjects.set(id, { id, name, assetKind: kind as AssetKind });
    }
  }
  return subjects;
}

/** An agent or a sidecar described these, and looking them over is optional (spec §10). */
async function findPacksToReview({ db }: Context): Promise<readonly Notice[]> {
  const { rows } = await sql<{ id: string; name: string; readyAt: string; revision: number }>`
    SELECT id, name, ready_at AS "readyAt", revision FROM packs WHERE status = 'analyzed'
  `.execute(db);
  const [first, ...others] = sortNaturally(rows, (row) => row.name);
  if (!first) return [];
  const packs = [first, ...others];
  return [
    {
      item: {
        type: "ready-for-review",
        key: "ready-for-review",
        fingerprint: newestOf(rows.map((row) => row.readyAt)),
        ...aboutPacks(packs),
        canDismiss: true,
        packs: packs.map((pack) => ({ ...nameOf(pack), revision: String(pack.revision) })),
        packCount: packs.length,
      },
      packIds: packs.map((pack) => pack.id),
      licenseId: null,
    },
  ];
}
