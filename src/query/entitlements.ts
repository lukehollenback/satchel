import { assertHuman, type Context, touchStamp } from "../context.ts";
import { inTransaction } from "../db/database.ts";
import { EditConflictError, InvalidInputError } from "./errors.ts";
import { recordProvenance } from "./fields.ts";
import { setPackEntitlement } from "./licenses.ts";
import { assertPackExists, getPackLicensing } from "./packs.ts";
import { revisionOf } from "./revision.ts";

/** What was bought, as far as somebody wrote it down (spec §7). */
export interface Entitlement {
  readonly store: string | null;
  readonly account: string | null;
  readonly orderRef: string | null;
  readonly purchasedAt: string | null;
  readonly seats: number | null;
  readonly receipt: string | null;
  readonly notes: string | null;
}

/** With the license that was bought. The pack can have another one by now. */
interface StoredEntitlement extends Entitlement {
  readonly licenseId: string;
}

export interface EntitlementView extends StoredEntitlement {
  readonly licenseName: string;
  /** An edit names the one that the person saw. */
  readonly revision: string;
}

export async function loadEntitlement(
  { db }: Context,
  id: string | null,
): Promise<EntitlementView | null> {
  if (id === null) return null;
  const entitlement = await db
    .selectFrom("entitlements")
    .innerJoin("licenses", "licenses.id", "entitlements.license_id")
    .select(["store", "account", "order_ref as orderRef", "purchased_at as purchasedAt"])
    .select(["seats", "receipt", "notes"])
    .select(["licenses.id as licenseId", "licenses.name as licenseName"])
    .where("entitlements.id", "=", id)
    .executeTakeFirstOrThrow();
  return { ...entitlement, revision: revisionFor(entitlement) };
}

function revisionFor(entitlement: StoredEntitlement): string {
  const { store, account, orderRef, purchasedAt, seats, receipt, notes, licenseId } = entitlement;
  return revisionOf([store, account, orderRef, purchasedAt, seats, receipt, notes, licenseId]);
}

/** What a person filled in. Null and an empty text say nothing. */
export type EntitlementInput = {
  readonly [K in keyof Entitlement]?: Entitlement[K] | undefined;
} & {
  /**
   * Only to say that the purchase is for the license that the pack has now. Without it, it stays
   * for the one that was bought.
   */
  readonly licenseId?: string | undefined;
};

export interface EntitlementEdit {
  readonly packId: string;
  /** Of the entitlement that the person saw, or null when there was none. */
  readonly revision: string | null;
  /** Null to remove it. */
  readonly entitlement: EntitlementInput | null;
}

/**
 * Adds, changes or removes what a person says about the purchase of a pack. From then on no sidecar
 * changes it, also when it was removed (AC-L37).
 */
export async function savePackEntitlement(
  ctx: Context,
  { packId, revision, entitlement }: EntitlementEdit,
): Promise<void> {
  assertHuman(ctx, "change what was bought");
  await inTransaction(ctx, async (tx) => {
    await assertPackExists(tx, packId);
    const { licenseId, entitlementId, isEntitlementDecided } = await getPackLicensing(tx, packId);
    // Without a license it is kept and not shown, so a person cannot mean it.
    const from = await loadEntitlement(tx, licenseId && entitlementId);
    if ((from?.revision ?? null) !== revision) {
      throw new EditConflictError(
        "The purchase changed since the page was opened, so nothing was saved. Look at it again.",
      );
    }
    const filled = entitlement && fill(entitlement);
    let to: StoredEntitlement | null = null;
    if (filled === null) {
      if (from === null || entitlementId === null) return;
      await tx.db
        .updateTable("packs")
        .set({ entitlement_id: null, ...touchStamp(tx) })
        .where("id", "=", packId)
        .execute();
      await tx.db.deleteFrom("entitlements").where("id", "=", entitlementId).execute();
    } else {
      if (licenseId === null) {
        throw new InvalidInputError(
          "The pack has no license, so nothing was saved about its purchase. Choose its license first.",
        );
      }
      const boughtId = entitlement?.licenseId ?? from?.licenseId ?? licenseId;
      if (boughtId !== licenseId && boughtId !== from?.licenseId) {
        throw new EditConflictError(
          "The pack has another license by now, so nothing was saved. Look at the purchase again.",
        );
      }
      to = { ...filled, licenseId: boughtId };
      if (isEntitlementDecided && revisionFor(to) === revision) return;
      const { orderRef: order_ref, purchasedAt: purchased_at, ...rest } = filled;
      const values = { ...rest, order_ref, purchased_at };
      await setPackEntitlement(tx, packId, boughtId, values, entitlementId);
    }
    await recordProvenance(tx, "pack", [packId], ["entitlement"]);
    await tx.events.record(tx, {
      type: "entitlement.changed",
      entity: "pack",
      entityId: packId,
      payload: { from: from && withoutPage(from), to },
    });
  });
}

/** What is stored of one, without what only a page needs. */
function withoutPage({ revision: _, licenseName: __, ...stored }: EntitlementView) {
  return stored;
}

/** Every field, with null for what says nothing. One in which nothing is filled in is none. */
function fill(input: EntitlementInput): Entitlement | null {
  const entitlement: Entitlement = {
    store: input.store || null,
    account: input.account || null,
    orderRef: input.orderRef || null,
    purchasedAt: input.purchasedAt || null,
    seats: input.seats ?? null,
    receipt: input.receipt || null,
    notes: input.notes || null,
  };
  return Object.values(entitlement).some((value) => value !== null) ? entitlement : null;
}
