import assert from "node:assert/strict";

import { type Context, IMPORTER, withActor } from "../../src/context.ts";
import { getAsset } from "../../src/query/asset-details.ts";
import { type AssetEdit, editAsset } from "../../src/query/edit-asset.ts";
import { editPack, type PackEdit } from "../../src/query/edit-pack.ts";
import { getLicense } from "../../src/query/license-admin.ts";
import { editLicense, type LicenseEdit } from "../../src/query/license-edit.ts";
import { getPack } from "../../src/query/pack-details.ts";
import { PACK_GROUP_TABLES } from "../../src/query/pack-groups.ts";
import { searchShelves } from "../../src/query/search.ts";
import { applySidecar, type SidecarReport } from "../../src/sidecar/apply.ts";
import { parseSidecar } from "../../src/sidecar/schema.ts";
import { PAGES_ALLOWED } from "./licenses.ts";

/** Saves fields of an asset right after its form was opened. */
export async function editAssetShown(
  ctx: Context,
  assetId: string,
  fields: AssetEdit["fields"],
): Promise<void> {
  const { editRevision: revision } = await getAsset(ctx, assetId);
  assert.equal(await editAsset(ctx, { assetId, revision, fields }, PAGES_ALLOWED), assetId);
}

/** Saves fields of a pack right after its form was opened. */
export async function editPackShown(
  ctx: Context,
  packId: string,
  fields: PackEdit["fields"],
): Promise<void> {
  const { editRevision: revision } = await getPack(ctx, packId);
  assert.equal(await editPack(ctx, { packId, revision, fields }, PAGES_ALLOWED), packId);
}

/** Saves details of a license right after its form was opened, and returns the id that has them. */
export async function editDetailsShown(
  ctx: Context,
  licenseId: string,
  details: LicenseEdit["details"],
): Promise<string> {
  const { editRevision: revision } = await getLicense(ctx, licenseId);
  return editLicense(ctx, { licenseId, revision, details }, PAGES_ALLOWED);
}

/** The id of the only asset with this name. */
export async function assetNamed({ db }: Context, name: string): Promise<string> {
  const rows = await db.selectFrom("assets").select("id").where("name", "=", name).execute();
  assert.equal(rows.length, 1, `Assets called "${name}"`);
  return rows[0]?.id ?? "";
}

/** The names of the assets that a search finds, sorted. */
export async function namesFound(ctx: Context, query: string): Promise<readonly string[]> {
  const { items } = await searchShelves(ctx, { query }, { limit: 50, perShelf: 50 });
  return items.flatMap((shelf) => shelf.assets.map((asset) => asset.name)).sort();
}

/** Who gave a pack or an asset each of its values, by field. */
export async function originsOf(
  { db }: Context,
  entityId: string,
): Promise<Readonly<Record<string, string>>> {
  const rows = await db
    .selectFrom("provenance")
    .select(["field", "source"])
    .where("entity_id", "=", entityId)
    .orderBy("field")
    .execute();
  return Object.fromEntries(rows.map((row) => [row.field, row.source]));
}

/** Every former name leads to something that is there, or to nothing on purpose. */
export async function assertFormerNamesLead({ db }: Context): Promise<void> {
  const tables = { ...PACK_GROUP_TABLES, tag: "tags", license: "licenses" } as const;
  for (const [entity, table] of Object.entries(tables)) {
    const strays = await db
      .selectFrom("former_names")
      .select("name_key")
      .where("entity", "=", entity)
      .where("target_id", "is not", null)
      .where("target_id", "not in", db.selectFrom(table).select("id"))
      .execute();
    assert.deepEqual(strays, [], `Former names of a ${entity} that is gone`);
  }
}

/** The payloads of all events of these types, in their order. */
export async function payloadsOf(
  { db }: Context,
  ...types: readonly string[]
  // biome-ignore lint/suspicious/noExplicitAny: A payload is whatever the event says.
): Promise<readonly any[]> {
  const rows = await db
    .selectFrom("events")
    .select("payload")
    .where("type", "in", types)
    .orderBy("id")
    .execute();
  return rows.map((row) => JSON.parse(row.payload ?? "null"));
}

/** Everything that an edit can write, to show that one wrote nothing. */
export async function contentOf({ db }: Context) {
  return {
    packs: await db.selectFrom("packs").selectAll().orderBy("id").execute(),
    assets: await db.selectFrom("assets").selectAll().orderBy("id").execute(),
    collections: await db.selectFrom("collections").selectAll().orderBy("id").execute(),
    vendors: await db.selectFrom("vendors").selectAll().orderBy("id").execute(),
    tags: await db.selectFrom("tags").selectAll().orderBy("id").execute(),
    packTags: await db.selectFrom("pack_tags").selectAll().orderBy("id").execute(),
    assetTags: await db.selectFrom("asset_tags").selectAll().orderBy("id").execute(),
    licenses: await db.selectFrom("licenses").selectAll().orderBy("id").execute(),
    terms: await db.selectFrom("license_terms").selectAll().orderBy("id").execute(),
    formerNames: await db.selectFrom("former_names").selectAll().orderBy("id").execute(),
    provenance: await db.selectFrom("provenance").selectAll().orderBy("id").execute(),
    search: await db.selectFrom("asset_search").selectAll().orderBy("id").execute(),
    events: await db.selectFrom("events").selectAll().orderBy("id").execute(),
    jobs: await db.selectFrom("jobs").selectAll().orderBy("id").execute(),
  };
}

/** Applies a sidecar to the pack of an archive, as one that arrives after the import. */
export async function applyLate(
  ctx: Context,
  archiveId: string,
  sidecar: unknown,
): Promise<SidecarReport> {
  const importer = withActor(ctx, IMPORTER);
  return applySidecar(importer, archiveId, parseSidecar(JSON.stringify(sidecar)), PAGES_ALLOWED);
}
