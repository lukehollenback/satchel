import { type Selectable, sql } from "kysely";

import { type Context, touchStamp } from "../context.ts";
import type { LicensesTable } from "../db/schema.ts";
import { foldName } from "../rules/words.ts";
import { readFormerNames } from "./former-names.ts";
import { duplicateDismissal, licenseCopyItemKey } from "./inbox-dismissals.ts";
import { duplicateCopies } from "./license-copies.ts";
import { duplicateLastVisit } from "./license-copy-jobs.ts";
import { findLicenseWithName, insertLicense, type TermStatements } from "./licenses.ts";

/**
 * Makes a local license with all that the curated one has, and moves the packs, assets and
 * entitlements of the curated one there (AC-L6). Returns the id of the local license. It is one
 * part of an edit, so run it in the transaction of that.
 */
export async function moveToLocalCopy(
  ctx: Context,
  license: {
    readonly id: string;
    /** The name that the edit gives the copy, which has to be free. */
    readonly name: string | undefined;
    /** The curated license with what the edit changes about it. */
    readonly values: Selectable<LicensesTable>;
  },
  terms: TermStatements,
): Promise<string> {
  const name = license.name ?? (await findFreeCopyName(ctx, license.values.name));
  const localId = await insertLicense(ctx, { ...license.values, name, slug: null }, terms);
  const copyIds = await duplicateCopies(ctx, license.id, localId);
  await duplicateLastVisit(ctx, license.id, localId);
  await duplicateDismissal(ctx, licenseCopyItemKey(license.id), licenseCopyItemKey(localId));

  const stamp = touchStamp(ctx);
  const moved = JSON.stringify(Object.fromEntries(copyIds));
  for (const table of ["packs", "assets"] as const) {
    // A confirmation goes on to point at the text that the person saw, and at that copy of it.
    await sql`
      UPDATE ${sql.table(table)}
      SET license_id = ${localId}, updated_at = ${stamp.updated_at},
        updated_by = ${stamp.updated_by},
        confirmed_copy_id = (
          SELECT moved.value FROM json_each(${moved}) AS moved WHERE moved.key = confirmed_copy_id
        )
      WHERE license_id = ${license.id}
    `.execute(ctx.db);
  }
  await ctx.db
    .updateTable("entitlements")
    .set({ license_id: localId, ...stamp })
    .where("license_id", "=", license.id)
    .execute();
  return localId;
}

/** The name of the next local copy of a curated license. */
export async function findFreeCopyName(ctx: Context, name: string): Promise<string> {
  // Nobody types this name, so it must not take an old one from the license that had it.
  const former = await readFormerNames(ctx, "license");
  for (let number = 1; ; number += 1) {
    const candidate = `${name} (local copy${number === 1 ? "" : ` ${number}`})`;
    if (former.has(foldName(candidate))) continue;
    if (!(await findLicenseWithName(ctx, candidate))) return candidate;
  }
}
