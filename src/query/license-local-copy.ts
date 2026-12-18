import { type Selectable, sql } from "kysely";

import { type Context, touchStamp } from "../context.ts";
import type { LicensesTable } from "../db/schema.ts";
import { duplicateCopies } from "./license-copies.ts";
import { duplicateFailedVisit } from "./license-copy-jobs.ts";
import { findLicenseByName, insertLicense, type TermStatements } from "./licenses.ts";

/**
 * Makes a local license with all that the curated one has, and moves the packs, assets and
 * entitlements of the curated one there (AC-L6). Returns the id of the local license. It is one
 * part of an edit, so run it in the transaction of that.
 */
export async function moveToLocalCopy(
  ctx: Context,
  license: Selectable<LicensesTable>,
  terms: TermStatements,
): Promise<string> {
  const name = await findFreeCopyName(ctx, license.name);
  const localId = await insertLicense(ctx, { ...license, name, slug: null }, terms);
  await duplicateCopies(ctx, license.id, localId);
  await duplicateFailedVisit(ctx, license.id, localId);

  const stamp = touchStamp(ctx);
  for (const table of ["packs", "assets"] as const) {
    // A confirmation goes on to point at the text that the person saw.
    await sql`
      UPDATE ${sql.table(table)}
      SET license_id = ${localId}, updated_at = ${stamp.updated_at},
        updated_by = ${stamp.updated_by},
        confirmed_copy_id = (
          SELECT moved.id FROM license_copies AS seen
          JOIN license_copies AS moved ON moved.sha256 = seen.sha256
          WHERE seen.id = confirmed_copy_id AND moved.license_id = ${localId}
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

async function findFreeCopyName(ctx: Context, name: string): Promise<string> {
  for (let number = 1; ; number += 1) {
    const candidate = `${name} (local copy${number === 1 ? "" : ` ${number}`})`;
    if (!(await findLicenseByName(ctx, candidate))) return candidate;
  }
}
