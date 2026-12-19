import { sql } from "kysely";

import type { Context } from "../context.ts";
import { beginsAtWord, sortNaturally } from "../rules/search-words.ts";
import { foldName } from "../rules/words.ts";
import type { Named } from "./named.ts";
import { readConsistently, remember } from "./remembered.ts";
import { type AssetCount, countAssets } from "./search.ts";
import type { TagSuggestion } from "./tags.ts";

/** The fields of a form that offer what the library has already (spec §3.1). */
export type SuggestedField = "vendor" | "style" | "collection";

const MAX_SUGGESTED = 20;

/**
 * The values of a field that begin with what was typed, the most used first (AC-D18). Those that
 * differ only in case and spacing are one, in the way that most of them are written.
 */
export async function suggestValues(
  ctx: Context,
  field: SuggestedField,
  typed = "",
): Promise<readonly TagSuggestion[]> {
  const start = foldName(typed);
  // Each letter that is typed asks again, and counting reads every pack or asset.
  const values = await remember(ctx, `suggestions:${field}`, () => countValues(ctx, field));
  return values.filter(({ name }) => foldName(name).startsWith(start)).slice(0, MAX_SUGGESTED);
}

const SOURCES = {
  vendor: sql`SELECT vendors.name FROM packs JOIN vendors ON vendors.id = packs.vendor_id`,
  style: sql`SELECT style AS name FROM assets`,
  collection: sql`
    SELECT collections.name FROM packs JOIN collections ON collections.id = packs.collection_id
  `,
} as const satisfies Readonly<Record<SuggestedField, unknown>>;

async function countValues(ctx: Context, field: SuggestedField): Promise<readonly TagSuggestion[]> {
  const { rows } = await sql<TagSuggestion>`
    SELECT name, count(*) AS count FROM (${SOURCES[field]})
    WHERE name IS NOT NULL AND name <> ''
    GROUP BY name ORDER BY count DESC, name
  `.execute(ctx.db);
  return [...Map.groupBy(rows, (row) => foldName(row.name)).values()]
    .map((same) => ({
      name: same[0]?.name ?? "",
      count: same.reduce((sum, row) => sum + row.count, 0),
    }))
    .sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : 1));
}

/** What a filter names by its id, and a person finds by a part of its name. */
export type NamedField = "pack" | "license";

/** `count` is the number of assets that a filter by it finds. */
export type NamedSuggestion = Named & TagSuggestion;

const IDS = {
  pack: { table: "packs", idOf: (row: AssetCount) => row.packId },
  license: { table: "licenses", idOf: (row: AssetCount) => row.licenseId },
} as const;

/** Those with a word that begins with what was typed, the ones with most assets first (AC-D18). */
export function suggestNamed(
  ctx: Context,
  field: NamedField,
  typed = "",
): Promise<readonly NamedSuggestion[]> {
  const { table, idOf } = IDS[field];
  return readConsistently(ctx, async (tx) => {
    const counts = new Map<string | null, number>();
    for (const row of await countAssets(tx)) {
      counts.set(idOf(row), (counts.get(idOf(row)) ?? 0) + row.count);
    }
    const rows = await tx.db.selectFrom(table).select(["id", "name"]).execute();
    const found = rows
      .map((row) => ({ ...row, count: counts.get(row.id) ?? 0 }))
      .filter(({ name, count }) => count > 0 && beginsAtWord(name, typed));
    // A sort keeps the order of equal ones.
    return sortNaturally(found, ({ name }) => name)
      .toSorted((a, b) => b.count - a.count)
      .slice(0, MAX_SUGGESTED);
  });
}
