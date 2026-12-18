import { sql } from "kysely";

import type { ActorSource, Context } from "../context.ts";
import { LICENSE_TERMS, type LicenseTermValue } from "../rules/license-terms.ts";
import { selectCopyMark } from "./copy-mark.ts";
import type { FieldEntity } from "./fields.ts";
import type { LicenseTermView } from "./license-admin.ts";
import type { LicenseState } from "./licenses.ts";

// What the pages of a pack and of an asset have in common.

/** The license that applies to a pack or an asset, with its state there (spec §7). */
export interface AppliedLicenseView {
  readonly id: string;
  readonly name: string;
  readonly url: string | null;
  readonly state: LicenseState;
  readonly hasCopy: boolean;
  /** All ten, in the order of the spec. */
  readonly terms: readonly LicenseTermView[];
}

export async function loadAppliedLicense(
  { db }: Context,
  licenseId: string | null,
  state: LicenseState,
): Promise<AppliedLicenseView | null> {
  if (licenseId === null) return null;
  const { hasCopy, ...license } = await db
    .selectFrom("licenses")
    .select(["id", "name", "url", selectCopyMark(sql.ref("licenses.id")).as("hasCopy")])
    .where("id", "=", licenseId)
    .executeTakeFirstOrThrow();
  const rows = await db
    .selectFrom("license_terms")
    .select(["term_key", "value", "note", "source_text as sourceText"])
    .where("license_id", "=", licenseId)
    .execute();
  const byKey = new Map(rows.map((row) => [row.term_key, row]));
  const terms = LICENSE_TERMS.map((term) => {
    const row = byKey.get(term.key);
    if (!row) throw new Error(`The term "${term.key}" is missing from a license.`);
    const { note, sourceText } = row;
    return { ...term, value: row.value as LicenseTermValue, note, sourceText };
  });
  return { ...license, state, hasCopy: hasCopy === 1, terms };
}

/** Where the value of a field came from. */
export interface ProvenanceView {
  readonly field: string;
  readonly source: ActorSource;
  readonly actor: string;
  readonly confidence: number | null;
  readonly evidence: string | null;
  readonly setAt: string;
  readonly acceptedAt: string | null;
}

export async function listProvenance(
  { db }: Context,
  entity: FieldEntity,
  id: string,
): Promise<readonly ProvenanceView[]> {
  const rows = await db
    .selectFrom("provenance")
    .select(["field", "source", "actor", "confidence", "evidence"])
    .select(["set_at as setAt", "accepted_at as acceptedAt"])
    .where("entity", "=", entity)
    .where("entity_id", "=", id)
    .orderBy("field")
    .execute();
  return rows.map((row) => ({ ...row, source: row.source as ActorSource }));
}

export interface TagView {
  readonly name: string;
  readonly source: ActorSource;
  readonly confidence: number | null;
  /** Whether an asset has it only because its pack does. */
  readonly isFromPack: boolean;
}

/** The tags of a pack, by name. */
export async function listPackTags({ db }: Context, packId: string): Promise<readonly TagView[]> {
  const rows = await db
    .selectFrom("pack_tags")
    .innerJoin("tags", "tags.id", "pack_tags.tag_id")
    .select(["tags.name", "pack_tags.source", "pack_tags.confidence"])
    .where("pack_tags.pack_id", "=", packId)
    .orderBy("tags.name")
    .execute();
  return rows.map((row) => ({ ...row, source: row.source as ActorSource, isFromPack: false }));
}

/** The tags of an asset, and then those that only its pack has. */
export async function listAssetTags(
  ctx: Context,
  assetId: string,
  packId: string,
): Promise<readonly TagView[]> {
  const rows = await ctx.db
    .selectFrom("asset_tags")
    .innerJoin("tags", "tags.id", "asset_tags.tag_id")
    .select(["tags.name", "asset_tags.source", "asset_tags.confidence"])
    .where("asset_tags.asset_id", "=", assetId)
    .orderBy("tags.name")
    .execute();
  const names = new Set(rows.map((row) => row.name));
  const inherited = (await listPackTags(ctx, packId)).filter((tag) => !names.has(tag.name));
  return [
    ...rows.map((row) => ({ ...row, source: row.source as ActorSource, isFromPack: false })),
    ...inherited.map((tag) => ({ ...tag, isFromPack: true })),
  ];
}
