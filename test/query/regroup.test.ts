import assert from "node:assert/strict";
import { test } from "node:test";

import { type RootOperationNode, sql } from "kysely";

import { listPackAssets, listPackFiles, listTagSources } from "../../src/query/regroup.ts";
import { openTestLibrary } from "../support/library.ts";
import { withQueryHook } from "../support/query-hook.ts";

test("reading one pack never reads the rows of every other pack", async () => {
  const lib = await openTestLibrary();
  try {
    const { db } = lib.ctx;
    const nodes: RootOperationNode[] = [];
    const ctx = withQueryHook(lib.ctx, { before: (node) => nodes.push(node) });
    await listPackFiles(ctx, "pack");
    await listPackAssets(ctx, "pack");
    await listTagSources(ctx, "pack");
    assert.equal(nodes.length, 4);
    for (const node of nodes) {
      const query = db.getExecutor().compileQuery(node, { queryId: "plan" });
      const text = query.sql.replaceAll("?", "'x'");
      const plan = await sql<{ detail: string }>`EXPLAIN QUERY PLAN ${sql.raw(text)}`.execute(db);
      for (const { detail } of plan.rows) {
        // An import does this once per pack, so a scan makes a large library slower and slower.
        assert.doesNotMatch(detail, /^SCAN|\(entity=\?\)/, text);
      }
    }
  } finally {
    await lib.close();
  }
});
