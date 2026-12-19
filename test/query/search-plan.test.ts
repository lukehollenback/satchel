import assert from "node:assert/strict";
import { test } from "node:test";

import { type Context, withActor } from "../../src/context.ts";
import { mergeAssets } from "../../src/query/grouping-decisions.ts";
import { listLicenseFiles } from "../../src/query/license-evidence.ts";
import { listUses } from "../../src/query/license-uses.ts";
import { listPackDocuments } from "../../src/query/pack-documents.ts";
import { listPolicies } from "../../src/query/policies.ts";
import {
  type AssetFilter,
  countFacets,
  listPackAssets,
  type SearchOptions,
  searchShelves,
} from "../../src/query/search.ts";
import { TEST_PERSON } from "../support/library.ts";
import { explain, recordStatements } from "../support/query-hook.ts";
import { withThreePacks } from "../support/searchable-packs.ts";

const SHELVES = { limit: 2, perShelf: 2 };
const PAGE = { limit: 2 };

/** Tables with a row for each asset or more, by the names that the statements give them. */
const LARGE = /^SCAN (s|tagged|asset_search|assets|files|asset_tags|provenance)\b/;

test("AC-Q4 a first page, a pack page and the facets read indexes and no whole table", () =>
  withThreePacks(async (ctx, packId) => {
    const tags = { tags: ["old", "new"], tagMode: "any" } as const;
    const narrow = { kinds: ["sprite"], licenseStates: ["unknown"] } as const;
    const unranked = { maxRanked: 1 };
    const [policy = assert.fail()] = await listPolicies(ctx);
    const blocked = { id: policy.id, result: "blocked" } as const;
    const cases: readonly { filter: AssetFilter; options?: SearchOptions; uses: string[] }[] = [
      { filter: {}, uses: ["asset_search_names"] },
      { filter: narrow, uses: ["asset_search_names"] },
      { filter: { ...tags, ...narrow }, uses: ["asset_tags_tag_id", "asset_search_rows"] },
      { filter: { query: "wall" }, uses: [] },
      { filter: { query: "wall", ...tags }, uses: ["asset_tags_tag_id", "asset_search_rows"] },
      { filter: { query: "wall", ...narrow }, options: unranked, uses: ["asset_search_facets"] },
      { filter: { query: "wall", ...tags }, options: unranked, uses: ["asset_search_facets"] },
      { filter: { policy: blocked }, uses: ["asset_search_names"] },
      { filter: { ...tags, policy: blocked }, uses: ["asset_tags_tag_id", "asset_search_rows"] },
      { filter: { query: "wall", policy: blocked }, uses: [] },
      {
        filter: { query: "wall", policy: blocked },
        options: unranked,
        uses: ["asset_search_facets"],
      },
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
          // This one holds only the files that are gone.
          if (step.includes("COVERING INDEX files_missing")) continue;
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

test("the evidence of one pack and the last merge of one asset are found by an index", () =>
  withThreePacks(async (ctx, packId) => {
    const [target, gone] = ["target", "gone"].map((id) => ({ assetId: id, revision: "x" }));
    assert.ok(target && gone);
    const runs = {
      documents: (hooked: Context) => listPackDocuments(hooked, [packId]),
      evidence: (hooked: Context) => listLicenseFiles(hooked, packId),
      // What a page asks for again after its answer was lost, or after somebody else merged it.
      merge: (hooked: Context) =>
        assert.rejects(mergeAssets(withActor(hooked, TEST_PERSON), { ...target, others: [gone] })),
    };
    for (const [name, run] of Object.entries(runs)) {
      const statements = (await recordStatements(ctx, run)).filter((text) => /select/i.test(text));
      const steps = await explain(ctx, statements);
      assert.ok(steps.length > 0, name);
      for (const step of steps) assert.doesNotMatch(step, /^SCAN/, name);
    }
  }));
