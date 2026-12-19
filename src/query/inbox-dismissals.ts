import { auditStamp, type Context } from "../context.ts";

/** The key of the Inbox item about sidecars that were not trusted. */
export const LOST_CLAIMS_KEY = "sidecar-claims";

/** The key of the Inbox item that asks for the text of a license. */
export function licenseCopyItemKey(licenseId: string): string {
  return `license-copy:${licenseId}`;
}

/**
 * Lets a dismissal hold for a new item too. It names what the person saw, so it only hides an item
 * that shows the same.
 */
export async function duplicateDismissal(
  ctx: Context,
  fromKey: string,
  toKey: string,
): Promise<void> {
  const dismissal = await ctx.db
    .selectFrom("inbox_dismissals")
    .selectAll()
    .where("item_key", "=", fromKey)
    .executeTakeFirst();
  if (!dismissal) return;
  await ctx.db
    .insertInto("inbox_dismissals")
    .values({ ...dismissal, id: ctx.newId(), item_key: toKey, ...auditStamp(ctx) })
    .execute();
}
