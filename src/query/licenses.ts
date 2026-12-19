import type { Insertable } from "kysely";

import { type AuditStamp, auditStamp, type Context, touchStamp } from "../context.ts";
import { inTransaction } from "../db/database.ts";
import type { LicensesTable } from "../db/schema.ts";
import {
  LICENSE_TERMS,
  type LicenseTermKey,
  type LicenseTermValue,
} from "../rules/license-terms.ts";
import { isBlank } from "../rules/plain-text.ts";
import { foldName } from "../rules/words.ts";
import type {
  SidecarEntitlement,
  SidecarLicense,
  SidecarLicenseDetails,
} from "../sidecar/schema.ts";
import { addLicenseCopy, hasLicenseText, listNewestCopyIds } from "./license-copies.ts";
import { findFreeSlug } from "./slugs.ts";

export interface LicenseMatch {
  readonly licenseId: string;
  /** Each term for which the sidecar says something else than the record. */
  readonly conflicts: readonly string[];
  readonly warnings: readonly string[];
}

/**
 * Finds the license that a sidecar names, or creates a local one (spec §6.4). An existing license
 * keeps its name, terms and texts, and what the sidecar says differently is reported.
 */
export async function ensureLicense(ctx: Context, license: SidecarLicense): Promise<LicenseMatch> {
  return inTransaction(ctx, async (tx) => {
    const existing = await findNamedLicense(tx, license);
    if (!existing) {
      const { name } = license;
      const licenseId = await insertLicense(tx, detailsOf(license), termsOf(license));
      const warnings = await takeCopies(tx, { id: licenseId, name }, license);
      return { licenseId, conflicts: [], warnings };
    }
    return {
      licenseId: existing.id,
      conflicts: await findConflicts(tx, existing, license),
      warnings: [
        ...findNameMismatch(existing, license),
        ...(await takeCopies(tx, existing, license)),
      ],
    };
  });
}

/**
 * Saves the texts that a sidecar has for a license, with their dates and addresses. Anyone can write
 * a sidecar, so a curated license and one that has a text keep theirs, and a warning says so
 * (AC-L26). An empty text says nothing.
 */
async function takeCopies(
  ctx: Context,
  { id: licenseId, name }: Pick<LicenseRow, "id" | "name">,
  license: SidecarLicense,
): Promise<readonly string[]> {
  // One without a text is a file of some pack, and an import finds those in the packs themselves.
  const copies = (license.copies ?? []).flatMap(({ text, ...copy }) =>
    text == null || isBlank(text) ? [] : [{ ...copy, text }],
  );
  if (copies.length === 0) return [];
  if (await canTakeCopies(ctx, licenseId)) {
    for (const { text, url, taken_at: takenAt } of copies) {
      const mediaType = "text/plain";
      await addLicenseCopy(ctx, { licenseId, source: "sidecar", url, mediaType, text, takenAt });
    }
    return [];
  }
  for (const { text } of copies) {
    if (await hasLicenseText(ctx, licenseId, text)) continue;
    return [`The license "${name}" keeps its saved texts, so those in the sidecar were left out.`];
  }
  return [];
}

async function canTakeCopies(ctx: Context, licenseId: string): Promise<boolean> {
  const { is_curated } = await ctx.db
    .selectFrom("licenses")
    .select("is_curated")
    .where("id", "=", licenseId)
    .executeTakeFirstOrThrow();
  return is_curated === 0 && (await listNewestCopyIds(ctx, licenseId)).size === 0;
}

/** The license that a sidecar means, by slug or else by name (spec §6.4). */
export async function findNamedLicense(
  ctx: Context,
  { slug, name }: Pick<SidecarLicense, "slug" | "name">,
): Promise<LicenseRow | undefined> {
  return (await findLicense(ctx, "slug", slug)) ?? (await findLicenseByName(ctx, name));
}

/** The license that a sidecar with this name and no slug means (spec §6.4). */
export async function findLicenseByName(
  ctx: Context,
  name: string,
): Promise<LicenseRow | undefined> {
  return (
    (await findLicense(ctx, "name", name)) ??
    // People often write the slug of a well-known license, such as `MIT` or `CC0-1.0`. The slug of
    // a local license was made from its name, and another name can give the same one.
    (await findLicense(ctx, "slug", name.toLowerCase(), { isCurated: true }))
  );
}

/** Only a slug can lead to a license with another name, and then one of the two is a mistake. */
function findNameMismatch(existing: LicenseRow, { name }: SidecarLicense): readonly string[] {
  if (foldName(name) === foldName(existing.name) || name.toLowerCase() === existing.slug) return [];
  return [
    `The sidecar's slug "${existing.slug}" means the license "${existing.name}", which was used, but its name says "${name}".`,
  ];
}

export interface LicenseRow {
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

export interface TermStatement {
  readonly value: LicenseTermValue;
  readonly note?: string | null | undefined;
  readonly sourceText?: string | null | undefined;
}

export type TermStatements = Readonly<Partial<Record<LicenseTermKey, TermStatement>>>;

/** The details of a license as they are stored. What is empty or absent is null. */
export function detailsOf(license: SidecarLicenseDetails) {
  return {
    name: license.name,
    slug: license.slug ?? null,
    version: license.version || null,
    publisher: license.publisher || null,
    spdx_id: license.spdx_id || null,
    url: license.url || null,
    credit_text: license.credit_text || null,
  };
}

export function termsOf({ terms }: SidecarLicenseDetails): TermStatements {
  return Object.fromEntries(
    LICENSE_TERMS.flatMap(({ key }) => {
      const term = terms?.[key];
      if (!term) return [];
      return [[key, { value: term.value, note: term.note, sourceText: term.source_quote }]];
    }),
  );
}

type NewLicense = Omit<
  Insertable<LicensesTable>,
  "id" | "slug" | "is_curated" | "url" | keyof AuditStamp
> & { readonly slug?: string | null | undefined; readonly url?: string | null | undefined };

/** Adds a local license. A term that is not given is unknown. A slug that is given must be free. */
export async function insertLicense(
  ctx: Context,
  license: NewLicense,
  terms: TermStatements,
): Promise<string> {
  const id = ctx.newId();
  const stamp = auditStamp(ctx);
  const slug =
    license.slug ??
    (await findFreeSlug(
      license.name,
      async (candidate) => (await findLicense(ctx, "slug", candidate)) !== undefined,
    ));
  await ctx.db
    .insertInto("licenses")
    .values({ ...license, id, slug, url: license.url || null, is_curated: 0, ...stamp })
    .execute();
  await ctx.db
    .insertInto("license_terms")
    .values(
      LICENSE_TERMS.map(({ key }) => {
        const term = terms[key];
        return {
          id: ctx.newId(),
          license_id: id,
          term_key: key,
          value: term?.value ?? "unknown",
          note: term?.note || null,
          source_text: term?.sourceText || null,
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

/**
 * Assigns a license to a pack. It has no confirmed copy afterwards, because that belongs to a
 * confirmation, which is made by `confirmLicense`.
 */
export async function setPackLicense(
  ctx: Context,
  packId: string,
  licenseId: string,
  state: LicenseState,
): Promise<void> {
  await ctx.db
    .updateTable("packs")
    .set({
      license_id: licenseId,
      license_state: state,
      confirmed_copy_id: null,
      ...touchStamp(ctx),
    })
    .where("id", "=", packId)
    .execute();
}

/**
 * Sets a license that applies to one asset instead of the pack's (spec §7). `confirmedCopyId` is
 * for a confirmation that moves here from another asset or the pack.
 */
export async function setAssetLicense(
  ctx: Context,
  assetId: string,
  licenseId: string,
  state: LicenseState,
  confirmedCopyId: string | null = null,
): Promise<void> {
  await ctx.db
    .updateTable("assets")
    .set({
      license_id: licenseId,
      license_state: state,
      confirmed_copy_id: confirmedCopyId,
      ...touchStamp(ctx),
    })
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
