import type { Context } from "../../src/context.ts";

/** Columns that differ between two libraries with the same content. */
const INCIDENTAL = /^(id|.*_id|entity|.*_(at|by)|root_path|missing|texture_refs|revision)$/;

type Row = Record<string, unknown>;

function content(row: Row): Row {
  return Object.fromEntries(Object.entries(row).filter(([key]) => !INCIDENTAL.test(key)));
}

const byText = (a: unknown, b: unknown): number => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1);

/**
 * Everything a library knows about its packs, without ids, folders, times and revisions. Two libraries that
 * hold the same packs, groups, metadata, statuses, licenses and provenance give equal dumps.
 */
export async function dumpLibrary({ db }: Context) {
  const all = {
    collections: await db.selectFrom("collections").selectAll().execute(),
    vendors: await db.selectFrom("vendors").selectAll().execute(),
    packs: await db.selectFrom("packs").selectAll().execute(),
    assets: await db.selectFrom("assets").selectAll().execute(),
    files: await db.selectFrom("files").selectAll().orderBy("rel_path").execute(),
    tags: await db.selectFrom("tags").selectAll().execute(),
    packTags: await db.selectFrom("pack_tags").selectAll().execute(),
    assetTags: await db.selectFrom("asset_tags").selectAll().execute(),
    provenance: await db.selectFrom("provenance").selectAll().execute(),
    licenses: await db.selectFrom("licenses").selectAll().execute(),
    terms: await db.selectFrom("license_terms").selectAll().execute(),
    entitlements: await db.selectFrom("entitlements").selectAll().execute(),
    evidence: await db.selectFrom("license_evidence").selectAll().execute(),
  };
  const slugOf = (id: string | null) => all.licenses.find((row) => row.id === id)?.slug ?? null;
  const tagsOf = (rows: readonly (Row & { tag_id: string })[]) =>
    rows
      .map((row) => ({ ...content(row), tag: all.tags.find(({ id }) => id === row.tag_id)?.name }))
      .sort(byText);
  const provenanceOf = (id: string) =>
    all.provenance
      .filter((row) => row.entity_id === id)
      .map((row) => ({ ...content(row), isAccepted: row.accepted_at !== null }))
      .sort(byText);

  const packs = all.packs.map((pack) => ({
    ...content(pack),
    license: slugOf(pack.license_id),
    collection: all.collections.find((row) => row.id === pack.collection_id)?.name ?? null,
    vendor: all.vendors.find((row) => row.id === pack.vendor_id)?.name ?? null,
    entitlement: all.entitlements
      .filter((row) => row.id === pack.entitlement_id)
      .map((row) => ({ ...content(row), license: slugOf(row.license_id) })),
    tags: tagsOf(all.packTags.filter((row) => row.pack_id === pack.id)),
    provenance: provenanceOf(pack.id),
    evidence: all.evidence
      .filter((row) => row.pack_id === pack.id)
      .map(content)
      .sort(byText),
    assets: all.assets
      .filter((asset) => asset.pack_id === pack.id)
      .map((asset) => ({
        ...content(asset),
        primary: all.files.find((file) => file.id === asset.primary_file_id)?.rel_path,
        license: slugOf(asset.license_id),
        files: all.files.filter((file) => file.asset_id === asset.id).map(content),
        tags: tagsOf(all.assetTags.filter((row) => row.asset_id === asset.id)),
        provenance: provenanceOf(asset.id),
      }))
      .sort((a, b) => ((a.primary ?? "") < (b.primary ?? "") ? -1 : 1)),
  }));
  return {
    packs: packs.sort(byText),
    collections: all.collections.map(content).sort(byText),
    vendors: all.vendors.map(content).sort(byText),
    tags: all.tags.map(content).sort(byText),
    entitlements: all.entitlements.length,
    licenses: all.licenses
      .map((license) => ({
        ...content(license),
        terms: all.terms
          .filter((term) => term.license_id === license.id)
          .map(content)
          .sort(byText),
      }))
      .sort(byText),
  };
}
