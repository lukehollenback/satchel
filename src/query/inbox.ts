import { assertHuman, auditStamp, type Context, touchStamp } from "../context.ts";
import { inSnapshot, inTransaction } from "../db/database.ts";
import { type InboxItem, listAllNotices, type Notice } from "./inbox-items.ts";
import type { LicenseState } from "./licenses.ts";
import { remember } from "./remembered.ts";

export type { InboxItem };

/** What the person saw is not in the Inbox in that way any more. Nothing was changed. */
export class InboxConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InboxConflictError";
  }
}

/** The notices of an asset, as far as they depend on it and not on its pack. */
export interface NoticedAsset {
  readonly packId: string;
  readonly licenseId: string | null;
  readonly licenseState: LicenseState;
  /** Whether one of its files is gone, and it is not ignored. */
  readonly isFileMissing: boolean;
}

/** The Inbox, and what each page shows of it (spec §11.1), always in the order of the spec. */
export interface Notices {
  readonly items: readonly InboxItem[];
  readonly ofPack: (packId: string) => readonly InboxItem[];
  readonly ofLicense: (licenseId: string) => readonly InboxItem[];
  /** Its own notices first. */
  readonly ofAsset: (asset: NoticedAsset) => readonly InboxItem[];
  /** Whether the pack has the notice about files that are gone. */
  readonly hasMissingFiles: (packId: string) => boolean;
}

/**
 * Everything that waits for a person, without what was dismissed. It is read from one moment of the
 * library, so that nothing moves from a later part to an earlier one and is missed (AC-U14). Every
 * open page asks for it every few seconds, so it is kept until something in the database changes.
 */
export function readNotices(ctx: Context): Promise<Notices> {
  return remember(ctx, "inbox", () =>
    inSnapshot(ctx, async (tx) => {
      const dismissals = await listDismissals(tx);
      return relate(
        (await listAllNotices(tx)).filter(({ item }) => !isDismissed(item, dismissals)),
      );
    }),
  );
}

export async function listInbox(ctx: Context): Promise<readonly InboxItem[]> {
  return (await readNotices(ctx)).items;
}

function relate(notices: readonly Notice[]): Notices {
  const byPack = new Map<string, Notice[]>();
  for (const notice of notices) {
    for (const packId of notice.packIds) {
      const others = byPack.get(packId);
      if (others) others.push(notice);
      else byPack.set(packId, [notice]);
    }
  }
  const byLicense = Map.groupBy(notices, (notice) => notice.licenseId);
  const itemsOf = (found: readonly Notice[] = []) => found.map((notice) => notice.item);
  return {
    items: itemsOf(notices),
    ofPack: (packId) => itemsOf(byPack.get(packId)),
    ofLicense: (licenseId) => itemsOf(byLicense.get(licenseId)),
    ofAsset: ({ packId, licenseId, licenseState, isFileMissing }) => {
      const shown = (byPack.get(packId) ?? []).filter(
        (notice) =>
          notice.licenseId === null ||
          (notice.licenseId === licenseId &&
            (notice.item.type !== "confirm-license" || licenseState !== "confirmed")),
      );
      const isOwn = ({ item }: Notice): boolean => isFileMissing && item.type === "file-missing";
      return itemsOf([...shown.filter(isOwn), ...shown.filter((notice) => !isOwn(notice))]);
    },
    hasMissingFiles: (packId) =>
      byPack.get(packId)?.some(({ item }) => item.type === "file-missing") ?? false,
  };
}

/** An item as a person saw it. */
export type ShownItem = Pick<InboxItem, "key" | "fingerprint">;

/** The item, when it still is what the person saw. Otherwise nothing may be done about it. */
async function getAsShown(
  ctx: Context,
  { key, fingerprint }: ShownItem,
  canAct: (item: InboxItem) => boolean,
  refusal: string,
): Promise<InboxItem> {
  const item = (await listAllNotices(ctx)).find((notice) => notice.item.key === key)?.item;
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
    const item = await getAsShown(
      tx,
      shown,
      (item) => "archiveId" in item && item.archiveId === archiveId,
      "This item of the Inbox is about another archive, so nothing was done.",
    );
    if (isDismissed(item, await listDismissals(tx))) throw new InboxConflictError(SETTLED);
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
    const item = await getAsShown(
      tx,
      { key, fingerprint },
      (item) => item.canDismiss,
      "This cannot be dismissed. It leaves the Inbox once it is done.",
    );
    if (isDismissed(item, await listDismissals(tx))) return;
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

/**
 * The fingerprint of these is the time when the last sidecar was not trusted, the last file went or
 * the last pack became ready. So a dismissal holds while there is nothing newer, also when the newest one was settled.
 */
const TIMED: ReadonlySet<InboxItem["type"]> = new Set([
  "sidecar-claims",
  "file-missing",
  "ready-for-review",
]);

function isDismissed(
  { type, key, fingerprint }: InboxItem,
  dismissals: ReadonlyMap<string, string>,
): boolean {
  const dismissed = dismissals.get(key);
  if (dismissed === undefined) return false;
  return TIMED.has(type) ? fingerprint <= dismissed : fingerprint === dismissed;
}
