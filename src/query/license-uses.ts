import { sql } from "kysely";

import type { Context } from "../context.ts";
import { compareEvidence, type LicenseEvidence } from "./license-evidence.ts";
import type { LicenseState } from "./licenses.ts";
import { revisionOf } from "./revision.ts";

/** A pack that has a license, as its own or on some of its assets (spec §7). */
export interface LicenseUse {
  readonly packId: string;
  readonly name: string;
  /** `confirmed` only when the license is confirmed everywhere in the pack. */
  readonly state: Exclude<LicenseState, "unknown">;
  /** False when only single assets have it, and the pack has another license or none. */
  readonly isPackLicense: boolean;
  readonly evidence: LicenseEvidence;
  /** Assets that have the license themselves. */
  readonly assetOverrides: number;
  /**
   * Changes when the license applies to other parts of the pack, or when its evidence says
   * something else. A confirmation names the one that the person saw.
   */
  readonly revision: string;
}

/** A use as it is stored, without what is only worked out for the page of one license. */
export interface StoredUse extends Omit<LicenseUse, "evidence" | "revision"> {
  readonly licenseId: string;
  /** The assets that have the license themselves, or null when all licenses were asked for. */
  readonly assetIds: string | null;
}

/** Which packs have which license, or have this one. */
export async function listUses(ctx: Context, licenseId?: string): Promise<readonly StoredUse[]> {
  const isWanted = licenseId === undefined ? sql`IS NOT NULL` : sql`= ${licenseId}`;
  // The ids come with their count in one statement, so that both are of the same moment.
  const assetIds = licenseId === undefined ? sql`NULL` : sql`group_concat(id)`;
  const { rows } = await sql<{
    licenseId: string;
    packId: string;
    name: string;
    isPackLicense: number;
    isConfirmed: number;
    assetOverrides: number;
    assetIds: string | null;
  }>`
    SELECT uses.license_id AS "licenseId", packs.id AS "packId", packs.name,
      max(is_pack_license) AS "isPackLicense", min(is_confirmed) AS "isConfirmed",
      sum(overrides) AS "assetOverrides", max(asset_ids) AS "assetIds"
    FROM (
      SELECT license_id, id AS pack_id, 1 AS is_pack_license,
        license_state IS 'confirmed' AS is_confirmed, 0 AS overrides, NULL AS asset_ids
      FROM packs WHERE license_id ${isWanted}
      UNION ALL
      SELECT license_id, pack_id, 0, min(license_state IS 'confirmed'), count(*), ${assetIds}
      FROM assets WHERE license_id ${isWanted} GROUP BY license_id, pack_id
    ) AS uses
    JOIN packs ON packs.id = uses.pack_id
    GROUP BY uses.license_id, packs.id
  `.execute(ctx.db);
  return rows.map(({ isPackLicense, isConfirmed, ...use }) => ({
    ...use,
    isPackLicense: isPackLicense === 1,
    state: isConfirmed === 1 ? "confirmed" : "proposed",
  }));
}

/** Adds the evidence and the revision to uses of one license. */
export async function describeUses(
  ctx: Context,
  licenseId: string,
  uses: readonly StoredUse[],
): Promise<readonly LicenseUse[]> {
  const packIds = uses.map((use) => use.packId);
  const evidenceByPack = await compareEvidence(ctx, licenseId, packIds);
  return uses.map(({ licenseId: _, assetIds, ...use }) => {
    const evidence = evidenceByPack.get(use.packId) ?? "none";
    const overrides = assetIds?.split(",").sort() ?? [];
    return { ...use, evidence, revision: revisionOf([use.isPackLicense, overrides, evidence]) };
  });
}
