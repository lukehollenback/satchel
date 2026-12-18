import assert from "node:assert/strict";
import { test } from "node:test";

import { sql } from "kysely";

import type { Context } from "../../src/context.ts";
import { listUses } from "../../src/query/license-uses.ts";
import {
  type AssetFilter,
  countFacets,
  listPackAssets,
  type SearchOptions,
  searchShelves,
} from "../../src/query/search.ts";
import { recordStatements } from "../support/query-hook.ts";
import { withThreePacks } from "../support/searchable-packs.ts";

const SHELVES = { limit: 2, perShelf: 2 };
const PAGE = { limit: 2 };

/** Tables with a row for each asset or more, by the names that the statements give them. */
const LARGE = /^SCAN (s|tagged|asset_search|assets|files|asset_tags|provenance)\b/;

/** How SQLite would answer each statement, one line for each step. */
async function explain(ctx: Context, statements: readonly string[]): Promise<string[]> {
  const steps: string[] = [];
  for (const statement of statements.filter((text) => !text.trimStart().startsWith("PRAGMA"))) {
    const text = sql.raw(statement.replaceAll("?", "'x'"));
    const plan = await sql<{ detail: string }>`EXPLAIN QUERY PLAN ${text}`.execute(ctx.db);
    steps.push(...plan.rows.map((row) => row.detail));
  }
  return steps;
}

test("AC-Q4 a first page, a pack page and the facets read indexes and no whole table", () =>
  withThreePacks(async (ctx, packId) => {
    const tags = { tags: ["old", "new"], tagMode: "any" } as const;
    const narrow = { kinds: ["sprite"], licenseStates: ["unknown"] } as const;
    const unranked = { maxRanked: 1 };
    const cases: readonly { filter: AssetFilter; options?: SearchOptions; uses: string[] }[] = [
      { filter: {}, uses: ["asset_search_names"] },
      { filter: narrow, uses: ["asset_search_names"] },
      { filter: { ...tags, ...narrow }, uses: ["asset_tags_tag_id", "asset_search_rows"] },
      { filter: { query: "wall" }, uses: [] },
      { filter: { query: "wall", ...tags }, uses: ["asset_tags_tag_id", "asset_search_rows"] },
      { filter: { query: "wall", ...narrow }, options: unranked, uses: ["asset_search_facets"] },
      { filter: { query: "wall", ...tags }, options: unranked, uses: ["asset_search_facets"] },
    ];
    for (const { filter, options, uses } of cases) {
      const label = JSON.stringify({ filter, ...options });
      const inPack = { ...filter, packId };
      const runs = {
        shelves: (hooked: Context) => searchShelves(hooked, filter, SHELVES, options),
        facets: (hooked: Context) => countFacets(hooked, filter),
        page: async (hooked: Context) => {
          const { nextCursor } = await listPackAssets(hooked, inPack, PAGE, options);
          assert.ok(nextCursor, label);
          await listPackAssets(hooked, inPack, { ...PAGE, cursor: nextCursor }, options);
        },
      };
      for (const [name, run] of Object.entries(runs)) {
        const steps = await explain(ctx, await recordStatements(ctx, run));
        assert.ok(steps.length > 0, label);
        for (const step of steps) {
          // Reading all of this index is how everything is counted. It holds all that is needed.
          if (step.includes("COVERING INDEX asset_search_facets")) continue;
          assert.doesNotMatch(step, LARGE, `${name} of ${label}`);
        }
        // Sorting a pack by name would read all of it for each page.
        if (name === "page" && filter.query === undefined) {
          assert.ok(!steps.some((step) => step.includes("FOR ORDER BY")), label);
        }
        if (name !== "shelves") continue;
        for (const index of uses) {
          assert.ok(
            steps.some((step) => step.includes(index)),
            `${index} for ${label}: ${steps.join("; ")}`,
          );
        }
      }
    }
  }));

test("the packs of one license are found without reading every asset", () =>
  withThreePacks(async (ctx) => {
    const steps = await explain(
      ctx,
      await recordStatements(ctx, (hooked) => listUses(hooked, "x")),
    );
    assert.ok(
      steps.some((step) => step.includes("assets_license_id")),
      steps.join("; "),
    );
    for (const step of steps) assert.doesNotMatch(step, LARGE);
  }));
