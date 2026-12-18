import { type Expression, sql } from "kysely";

import { assertHuman, auditStamp, type Context, touchStamp } from "../context.ts";
import { inSnapshot, inTransaction } from "../db/database.ts";
import { sortNaturally } from "../rules/search-words.ts";
import { parseKeptFolders } from "./archives.ts";
import { licenseCopyItemKey } from "./inbox-dismissals.ts";
import { type LicenseSummary, listLicenses } from "./license-admin.ts";
import { LICENSE_COPY_KEY } from "./license-copy-jobs.ts";
import { listUses, type StoredUse } from "./license-uses.ts";
import { remember } from "./remembered.ts";
import { revisionOf } from "./revision.ts";

const MAX_PATHS_NAMED = 3;

interface InboxItemBase {
  /** Stays the same for as long as the item is about the same thing. */
  readonly key: string;
  /** Changes when the thing does or happens again. A dismissal names the one that the person saw. */
  readonly fingerprint: string;
  /** False for optional work, which does not count. */
  readonly needsPerson: boolean;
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
        readonly vendor: string | null;
        readonly packs: readonly { readonly id: string; readonly name: string }[];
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
      }
    | { readonly type: "ready-for-review"; readonly packs: number }
  );

/** What the person saw is not in the Inbox in that way any more. Nothing was changed. */
export class InboxConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InboxConflictError";
  }
}

/**
 * Everything that waits for a person, without what was dismissed, in the order of spec §11.1. It is
 * read from one moment of the library, so that nothing moves from a later part to an earlier one
 * and is missed (AC-U14).
 */
export function listInbox(ctx: Context): Promise<readonly InboxItem[]> {
  return inSnapshot(ctx, async (tx) => leaveOutDismissed(tx, await listAllItems(tx)));
}

/**
 * How many items need a person. Every open page asks for it every few seconds, so it describes no
 * licenses, and the answer is kept until something in the database changes.
 */
export function countInbox(ctx: Context): Promise<number> {
  return remember(ctx, "inbox-count", () =>
    inSnapshot(ctx, async (tx) => {
      const uses = await listWantedUses(tx);
      const others = await leaveOutDismissed(tx, await listOtherItems(tx, uses));
      return groupUnconfirmed(uses).size + others.filter((item) => item.needsPerson).length;
    }),
  );
}

/** An item as a person saw it. */
export type ShownItem = Pick<InboxItemBase, "key" | "fingerprint">;

/** The item, when it still is what the person saw. Otherwise nothing may be done about it. */
async function getAsShown(
  ctx: Context,
  { key, fingerprint }: ShownItem,
  canAct: (item: InboxItem) => boolean,
  refusal: string,
): Promise<InboxItem> {
  const item = (await listAllItems(ctx)).find((candidate) => candidate.key === key);
  if (!item) throw new InboxConflictError(SETTLED);
  if (!canAct(item)) throw new InboxConflictError(refusal);
  if (item.fingerprint !== fingerprint) {
    throw new InboxConflictError(
      "This changed since the page was opened, so nothing was done. Look at it again.",
    );
  }
  return item;
}

const SETTLED = "This is no longer in the Inbox, because it was settled.";

/**
 * Does what a person decided at an item about an archive, unless that was settled, changed or
 * dismissed since they saw it (AC-U60). The check and the decision are one transaction.
 */
export async function decideAtInboxItem(
  ctx: Context,
  archiveId: string,
  shown: ShownItem,
  decide: (tx: Context) => Promise<void>,
): Promise<void> {
  await inTransaction(ctx, async (tx) => {
    await getAsShown(
      tx,
      shown,
      (item) => "archiveId" in item && item.archiveId === archiveId,
      "This item of the Inbox is about another archive, so nothing was done.",
    );
    if ((await listDismissals(tx)).get(shown.key) === shown.fingerprint) {
      throw new InboxConflictError(SETTLED);
    }
    await decide(tx);
  });
}

/**
 * Takes this occurrence of an item out of the Inbox (AC-U8, AC-U13, AC-U15). `fingerprint` is the
 * one that the person saw. Dismissing the same item again changes nothing.
 */
export async function dismissInboxItem(
  ctx: Context,
  key: string,
  fingerprint: string,
): Promise<void> {
  assertHuman(ctx, "dismiss an Inbox item");
  await inTransaction(ctx, async (tx) => {
    await getAsShown(
      tx,
      { key, fingerprint },
      (item) => item.canDismiss,
      "This cannot be dismissed. It leaves the Inbox once it is done.",
    );
    if ((await listDismissals(tx)).get(key) === fingerprint) return;
    await tx.db
      .insertInto("inbox_dismissals")
      .values({ id: tx.newId(), item_key: key, fingerprint, ...auditStamp(tx) })
      .onConflict((conflict) =>
        conflict.column("item_key").doUpdateSet({ fingerprint, ...touchStamp(tx) }),
      )
      .execute();
    await tx.events.record(tx, {
      type: "inbox.dismissed",
      entity: "inbox_item",
      entityId: key,
      payload: { fingerprint },
    });
  });
}

async function listDismissals({ db }: Context): Promise<ReadonlyMap<string, string>> {
  const rows = await db
    .selectFrom("inbox_dismissals")
    .select(["item_key", "fingerprint"])
    .execute();
  return new Map(rows.map((row) => [row.item_key, row.fingerprint]));
}

async function leaveOutDismissed(
  ctx: Context,
  items: readonly InboxItem[],
): Promise<readonly InboxItem[]> {
  const dismissals = await listDismissals(ctx);
  return items.filter((item) => dismissals.get(item.key) !== item.fingerprint);
}

async function listAllItems(ctx: Context): Promise<readonly InboxItem[]> {
  const uses = await listWantedUses(ctx);
  return [...(await findLicensesToConfirm(ctx, uses)), ...(await listOtherItems(ctx, uses))];
}

/** All items except licenses to confirm, whose terms take longer to read than all of these. */
async function listOtherItems(
  ctx: Context,
  uses: readonly StoredUse[],
): Promise<readonly InboxItem[]> {
  return [
    ...(await findPacksWithoutLicense(ctx)),
    ...(await findMissingCopies(ctx, uses)),
    ...(await findPossibleUpdates(ctx)),
    ...(await findFailedImports(ctx)),
    ...(await findSidecarProblems(ctx)),
    ...(await findPacksToReview(ctx)),
  ];
}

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
): Promise<readonly InboxItem[]> {
  const unconfirmed = groupUnconfirmed(uses);
  if (unconfirmed.size === 0) return [];
  return (await listLicenses(ctx)).flatMap((license): InboxItem[] => {
    const packs = unconfirmed.get(license.id) ?? [];
    const [first] = packs;
    if (!first) return [];
    return [
      {
        type: "confirm-license",
        key: `confirm-license:${license.id}`,
        fingerprint: revisionOf([license.revision, packs.map((use) => use.packId).sort()]),
        needsPerson: true,
        canDismiss: false,
        license,
        packs: packs.length,
        onlyPack: packs.length === 1 ? first.name : null,
      },
    ];
  });
}

/** A pack has to have its files, and one that was set aside as a whole needs nothing (AC-U11). */
async function findPacksWithoutLicense({ db }: Context): Promise<readonly InboxItem[]> {
  const rows = await db
    .selectFrom("packs")
    .select(["id", "name", "vendor"])
    .where("license_id", "is", null)
    .where("status", "not in", ["staged", "ignored"])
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
    .orderBy("id")
    .execute();
  const packs = sortNaturally(rows, (row) => row.name);
  const byVendor = Map.groupBy(packs, (row) => row.vendor || null);
  const vendors = sortNaturally(
    [...byVendor.keys()].filter((vendor) => vendor !== null),
    (v) => v,
  );
  return [...vendors, null].flatMap((vendor): InboxItem[] => {
    const own = byVendor.get(vendor);
    if (!own) return [];
    return [
      {
        type: "choose-license",
        // Nothing after the colon stands for no vendor, because no vendor has an empty name.
        key: `choose-license:${vendor ?? ""}`,
        fingerprint: revisionOf(own.map((pack) => pack.id).sort()),
        needsPerson: true,
        canDismiss: false,
        vendor,
        packs: own.map(({ id, name }) => ({ id, name })),
      },
    ];
  });
}

/** Licenses that a pack has, with an address, no copy, and no job that may still save one. */
async function findMissingCopies(
  { db }: Context,
  uses: readonly StoredUse[],
): Promise<readonly InboxItem[]> {
  const used = new Set(uses.map((use) => use.licenseId));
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
    ({ id, name, url, state, reason }): InboxItem[] => {
      if (!url || !used.has(id)) return [];
      return [
        {
          type: "license-copy",
          key: licenseCopyItemKey(id),
          // Satchel tries a page again by itself, so neither the time nor the reason is part of it.
          fingerprint: revisionOf([url, state]),
          needsPerson: true,
          canDismiss: true,
          licenseId: id,
          name,
          url,
          reason,
        },
      ];
    },
  );
}

async function findPossibleUpdates({ db }: Context): Promise<readonly InboxItem[]> {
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
    type: "possible-update",
    key: `possible-update:${row.archiveId}`,
    fingerprint: revisionOf([sha256, packId]),
    needsPerson: true,
    canDismiss: false,
    ...row,
  }));
}

async function findFailedImports({ db }: Context): Promise<readonly InboxItem[]> {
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
      type: "failed-import",
      key: `failed-import:${row.id}`,
      fingerprint: revisionOf([row.sha256, reason, keptFolders, row.failed_at]),
      needsPerson: true,
      canDismiss: true,
      archiveId: row.id,
      path: row.path,
      reason,
      keptFolders,
    };
  });
}

/**
 * Archives whose sidecar changed, cannot be used, or names files that were not found. An import
 * that is still to come reads the sidecar itself, and nothing reads that of an ignored archive.
 */
async function findSidecarProblems({ db }: Context): Promise<readonly InboxItem[]> {
  const rows = await db
    .selectFrom("archives")
    .select([
      "id",
      "path",
      "sidecar_pending",
      "sidecar_listed",
      "sidecar_noted_at",
      "sidecar_refused",
      "sidecar_error",
      "sidecar_sha256",
      // A sidecar can name very many paths, so only a few of them leave the database.
      (eb) => countReported(eb.ref("report"), "unmatchedPaths").as("unmatchedCount"),
      (eb) => firstReported(eb.ref("report"), "unmatchedPaths").as("unmatched"),
      (eb) => countReported(eb.ref("report"), "ambiguousPaths").as("ambiguousCount"),
      (eb) => firstReported(eb.ref("report"), "ambiguousPaths").as("ambiguous"),
    ])
    .where("state", "in", ["imported", "held"])
    .execute();
  return sortNaturally(rows, (row) => row.path).flatMap((row): InboxItem[] => {
    const item = (
      problem: "changed" | "invalid" | "unmatched",
      detail: string,
      content: string | null,
    ): InboxItem => ({
      type: "sidecar",
      key: `sidecar:${row.id}`,
      fingerprint: revisionOf([problem, content, detail, row.sidecar_noted_at]),
      needsPerson: true,
      canDismiss: true,
      archiveId: row.id,
      path: row.path,
      problem,
      detail,
    });
    if (row.sidecar_pending === 1) {
      return [item("changed", "The sidecar changed after it was applied.", row.sidecar_listed)];
    }
    if (row.sidecar_error !== null) {
      return [item("invalid", row.sidecar_error, row.sidecar_refused)];
    }
    const lists = [
      namePaths("Paths without a file in the pack", row.unmatched, row.unmatchedCount),
      namePaths("Paths that could be more than one file", row.ambiguous, row.ambiguousCount),
    ].filter((text) => text !== null);
    return lists.length === 0 ? [] : [item("unmatched", lists.join(" "), row.sidecar_sha256)];
  });
}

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

function namePaths(title: string, firstPaths: string, count: number): string | null {
  if (count === 0) return null;
  const names = (JSON.parse(firstPaths) as readonly string[]).map((path) => `"${path}"`);
  const more = count - names.length;
  return `${title}: ${names.join(", ")}${more > 0 ? ` and ${more} more` : ""}.`;
}

/** An agent or a sidecar described these, and looking them over is optional (spec §10). */
async function findPacksToReview({ db }: Context): Promise<readonly InboxItem[]> {
  const { packs } = await db
    .selectFrom("packs")
    .select((eb) => eb.fn.countAll<number>().as("packs"))
    .where("status", "=", "analyzed")
    .executeTakeFirstOrThrow();
  if (packs === 0) return [];
  return [
    {
      type: "ready-for-review",
      key: "ready-for-review",
      fingerprint: revisionOf(packs),
      needsPerson: false,
      canDismiss: false,
      packs,
    },
  ];
}
