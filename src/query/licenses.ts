import { auditStamp, type Context, touchStamp } from "../context.ts";
import { inTransaction } from "../db/database.ts";
import { LICENSE_TERMS } from "../rules/license-terms.ts";
import { foldName } from "../rules/words.ts";
import type { SidecarEntitlement, SidecarLicense } from "../sidecar/schema.ts";
import { findFreeSlug } from "./slugs.ts";

export interface LicenseMatch {
  readonly licenseId: string;
  /** Each term for which the sidecar says something else than the record. */
  readonly conflicts: readonly string[];
  readonly warnings: readonly string[];
}

/**
 * Finds the license that a sidecar names, or creates a local one (spec §6.4). An existing license
 * keeps its name and terms, and what the sidecar says differently is reported.
 */
export async function ensureLicense(ctx: Context, license: SidecarLicense): Promise<LicenseMatch> {
  return inTransaction(ctx, async (tx) => {
    const existing =
      (await findLicense(tx, "slug", license.slug)) ??
      (await findLicense(tx, "name", license.name)) ??
      // People often write the slug of a well-known license, such as `MIT` or `CC0-1.0`. The slug
      // of a local license was made from its name, and another name can give the same one.
      (await findLicense(tx, "slug", license.name.toLowerCase(), { isCurated: true }));
    if (!existing) {
      return { licenseId: await createLicense(tx, license), conflicts: [], warnings: [] };
    }
    return {
      licenseId: existing.id,
      conflicts: await findConflicts(tx, existing, license),
      warnings: findNameMismatch(existing, license),
    };
  });
}

/** Only a slug can lead to a license with another name, and then one of the two is a mistake. */
function findNameMismatch(existing: LicenseRow, { name }: SidecarLicense): readonly string[] {
  if (foldName(name) === foldName(existing.name) || name.toLowerCase() === existing.slug) return [];
  return [
    `The sidecar's slug "${existing.slug}" means the license "${existing.name}", which was used, but its name says "${name}".`,
  ];
}

interface LicenseRow {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
}

async function findLicense(
  ctx: Context,
  column: "slug" | "name",
  value: string | null | undefined,
  { isCurated = false } = {},
): Promise<LicenseRow | undefined> {
  if (value == null) return undefined;
  return ctx.db
    .selectFrom("licenses")
    .select(["id", "slug", "name"])
    .where(column, "=", value)
    .$if(isCurated, (query) => query.where("is_curated", "=", 1))
    .orderBy("id")
    .executeTakeFirst();
}

/** A term that the sidecar leaves unknown is no statement, so it conflicts with nothing. */
async function findConflicts(
  ctx: Context,
  existing: LicenseRow,
  license: SidecarLicense,
): Promise<readonly string[]> {
  const rows = await ctx.db
    .selectFrom("license_terms")
    .select(["term_key", "value"])
    .where("license_id", "=", existing.id)
    .execute();
  const values = new Map(rows.map((row) => [row.term_key, row.value]));
  return LICENSE_TERMS.flatMap(({ key }) => {
    const given = license.terms?.[key]?.value ?? "unknown";
    const kept = values.get(key) ?? "unknown";
    if (given === "unknown" || given === kept) return [];
    return `The license "${existing.name}" keeps "${key}" as "${kept}", but the sidecar says "${given}".`;
  });
}

async function createLicense(ctx: Context, license: SidecarLicense): Promise<string> {
  const id = ctx.newId();
  const stamp = auditStamp(ctx);
  // A given slug is free, or the license would have been found by it.
  const slug =
    license.slug ??
    (await findFreeSlug(
      license.name,
      async (candidate) => (await findLicense(ctx, "slug", candidate)) !== undefined,
    ));
  await ctx.db
    .insertInto("licenses")
    .values({ id, slug, name: license.name, url: license.url ?? null, is_curated: 0, ...stamp })
    .execute();
  await ctx.db
    .insertInto("license_terms")
    .values(
      LICENSE_TERMS.map(({ key }) => {
        const term = license.terms?.[key];
        return {
          id: ctx.newId(),
          license_id: id,
          term_key: key,
          value: term?.value ?? "unknown",
          note: term?.note || null,
          source_text: term?.source_quote || null,
          ...stamp,
        };
      }),
    )
    .execute();
  return id;
}

/** The names of these licenses by id. */
export async function listLicenseNames(
  ctx: Context,
  ids: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  const rows = await ctx.db
    .selectFrom("licenses")
    .select(["id", "name"])
    .where("id", "in", ids)
    .execute();
  return new Map(rows.map((row) => [row.id, row.name]));
}

export type LicenseState = "unknown" | "proposed" | "confirmed";

export async function setPackLicense(
  ctx: Context,
  packId: string,
  licenseId: string,
  state: LicenseState,
): Promise<void> {
  await ctx.db
    .updateTable("packs")
    .set({ license_id: licenseId, license_state: state, ...touchStamp(ctx) })
    .where("id", "=", packId)
    .execute();
}

/** Sets a license that applies to one asset instead of the pack's (spec §7). */
export async function setAssetLicense(
  ctx: Context,
  assetId: string,
  licenseId: string,
  state: LicenseState,
): Promise<void> {
  await ctx.db
    .updateTable("assets")
    .set({ license_id: licenseId, license_state: state, ...touchStamp(ctx) })
    .where("id", "=", assetId)
    .execute();
}

/** Stores the grant that a pack was bought with. `replacedId` is the pack's own earlier record. */
export async function setPackEntitlement(
  ctx: Context,
  packId: string,
  licenseId: string,
  entitlement: SidecarEntitlement,
  replacedId: string | null,
): Promise<void> {
  const values = {
    license_id: licenseId,
    store: entitlement.store || null,
    account: entitlement.account || null,
    order_ref: entitlement.order_ref || null,
    purchased_at: entitlement.purchased_at || null,
    seats: entitlement.seats ?? null,
    receipt: entitlement.receipt || null,
    notes: entitlement.notes || null,
  };
  if (replacedId !== null) {
    await ctx.db
      .updateTable("entitlements")
      .set({ ...values, ...touchStamp(ctx) })
      .where("id", "=", replacedId)
      .execute();
    return;
  }
  const id = ctx.newId();
  await ctx.db
    .insertInto("entitlements")
    .values({ id, ...values, ...auditStamp(ctx) })
    .execute();
  await ctx.db
    .updateTable("packs")
    .set({ entitlement_id: id, ...touchStamp(ctx) })
    .where("id", "=", packId)
    .execute();
}
