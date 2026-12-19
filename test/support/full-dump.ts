import { sql } from "kysely";

import type { Context } from "../../src/context.ts";

type Row = Record<string, unknown>;

/**
 * Tables that a backup does not carry (spec §6.5). Every other table is compared, so that a new one
 * is noticed here.
 */
const NOT_IN_A_BACKUP = new Set([
  "archives",
  "archive_copies",
  "events",
  "former_names",
  "inbox_dismissals",
  "jobs",
  "license_copy_attempts",
  // What speaks for a license is worked out again from the files.
  "license_evidence",
  "policies",
  "preview_failures",
  "sidecar_export_packs",
  "sidecar_exports",
  "users",
]);

/** Columns that two libraries with the same content need not share. Each other one is compared. */
const INCIDENTAL: ReadonlySet<string> = new Set([
  "created_at",
  "created_by",
  "updated_at",
  "updated_by",
  // The folder of a pack depends on what else is in the library.
  "packs.root_path",
  "packs.ready_at",
  // It counts the changes in one library, so that a review accepts only what was shown.
  "packs.revision",
  // Looked up on the disk again.
  "files.missing",
  "files.gone_at",
]);

/**
 * Every row of a library that a backup has to carry, with the natural name of what an id stands
 * for in place of the id. Unlike `dumpLibrary` it has the times and persons of all values, the
 * saved copies and the marks of a person. It reads the tables and columns that there are, so that
 * nothing new can be missing from it unnoticed.
 */
export async function dumpEverything({ db }: Context): Promise<Record<string, string[]>> {
  const { rows: tables } = await sql<{ name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name
  `.execute(db);
  const names = tables
    .map((table) => table.name)
    .filter((name) => !/^(sqlite|kysely|asset_search|assets_fts)/.test(name))
    .filter((name) => !NOT_IN_A_BACKUP.has(name));
  const content = new Map<string, Row[]>();
  for (const name of names) {
    content.set(name, (await sql<Row>`SELECT * FROM ${sql.table(name)}`.execute(db)).rows);
  }
  const rowsOf = (name: string): Row[] => content.get(name) ?? [];
  // A backup is about packs, so a tag or a license that nothing has any more is not in it.
  const keep = (table: string, isKept: (row: Row) => boolean): void => {
    content.set(table, rowsOf(table).filter(isKept));
  };
  const tags = new Set([...rowsOf("pack_tags"), ...rowsOf("asset_tags")].map((row) => row.tag_id));
  keep("tags", (row) => tags.has(row.id));
  const licenses = new Set(
    ["packs", "assets", "entitlements"].flatMap(rowsOf).map((row) => row.license_id),
  );
  for (const { id, is_curated } of rowsOf("licenses")) if (is_curated === 1) licenses.add(id);
  keep("licenses", (row) => licenses.has(row.id));
  keep("license_terms", (row) => licenses.has(row.license_id));
  keep("license_copies", (row) => licenses.has(row.license_id));

  const { rows: archives } = await sql<Row>`SELECT pack_id, path FROM archives`.execute(db);
  const nameOf = new Map<unknown, string>(
    archives.map(({ pack_id, path }) => [pack_id, `pack ${path}`]),
  );
  for (const row of rowsOf("files")) {
    nameOf.set(row.id, `file ${nameOf.get(row.pack_id)}/${row.rel_path}`);
  }
  // An asset is known by its files.
  for (const [assetId, files] of Map.groupBy(rowsOf("files"), (row) => row.asset_id)) {
    nameOf.set(assetId, `asset ${files.map((row) => nameOf.get(row.id)).sort()[0]}`);
  }
  for (const row of rowsOf("collections")) nameOf.set(row.id, `collection ${row.name}`);
  for (const row of rowsOf("vendors")) nameOf.set(row.id, `vendor ${row.name}`);
  for (const row of rowsOf("tags")) nameOf.set(row.id, `tag ${row.name}`);
  for (const row of rowsOf("licenses")) nameOf.set(row.id, `license ${row.slug}`);
  for (const row of rowsOf("packs")) {
    if (row.entitlement_id) nameOf.set(row.entitlement_id, `bought ${nameOf.get(row.id)}`);
  }
  for (const { id, ...row } of rowsOf("license_copies")) {
    const { license_id, taken_at, taken_by, source, sha256 } = row;
    const names = [nameOf.get(license_id), taken_at, taken_by, source, sha256];
    nameOf.set(id, `copy ${names.join(" ")}`);
  }

  return Object.fromEntries(
    names.map((table) => [
      table,
      rowsOf(table)
        .map((row) =>
          JSON.stringify(
            Object.fromEntries(
              Object.entries(row)
                .filter(([key]) => key !== "id" || nameOf.has(row.id))
                .filter(([key]) => !INCIDENTAL.has(key) && !INCIDENTAL.has(`${table}.${key}`))
                .map(([key, value]) => [key, nameOf.get(value) ?? value]),
            ),
          ),
        )
        .sort(),
    ]),
  );
}
