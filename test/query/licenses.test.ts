import assert from "node:assert/strict";
import { test } from "node:test";

import { type Context, withActor } from "../../src/context.ts";
import { ensureLicense } from "../../src/query/licenses.ts";
import { LICENSE_TERMS } from "../../src/rules/license-terms.ts";
import { openTestLibrary } from "../support/library.ts";

async function withContext(run: (ctx: Context) => Promise<void>): Promise<void> {
  const lib = await openTestLibrary();
  try {
    await run(withActor(lib.ctx, { source: "agent", name: "indexer" }));
  } finally {
    await lib.close();
  }
}

async function licenseRow({ db }: Context, id: string) {
  return db.selectFrom("licenses").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
}

async function termsOf({ db }: Context, id: string): Promise<Record<string, string>> {
  const rows = await db
    .selectFrom("license_terms")
    .select(["term_key", "value"])
    .where("license_id", "=", id)
    .execute();
  return Object.fromEntries(rows.map((row) => [row.term_key, row.value]));
}

test("a new license is local and has all ten terms, unknown where not given", () =>
  withContext(async (ctx) => {
    const { licenseId, conflicts } = await ensureLicense(ctx, {
      name: "Example License",
      url: "https://example.com/license",
      terms: {
        commercial_use: { value: "yes", source_quote: "Use it commercially." },
        engine_restricted: { value: "yes", note: "One engine." },
      },
    });
    assert.deepEqual(conflicts, []);
    const row = await licenseRow(ctx, licenseId);
    assert.deepEqual(
      [row.slug, row.name, row.url, row.is_curated, row.created_by],
      ["example-license", "Example License", "https://example.com/license", 0, "agent:indexer"],
    );
    const unknown = Object.fromEntries(LICENSE_TERMS.map(({ key }) => [key, "unknown"]));
    assert.deepEqual(await termsOf(ctx, licenseId), {
      ...unknown,
      commercial_use: "yes",
      engine_restricted: "yes",
    });
    const details = await ctx.db
      .selectFrom("license_terms")
      .select(["term_key", "note", "source_text"])
      .where("license_id", "=", licenseId)
      .where((eb) => eb.or([eb("note", "is not", null), eb("source_text", "is not", null)]))
      .orderBy("term_key")
      .execute();
    assert.deepEqual(details, [
      { term_key: "commercial_use", note: null, source_text: "Use it commercially." },
      { term_key: "engine_restricted", note: "One engine.", source_text: null },
    ]);
  }));

test("a seeded license is reused by its slug, its exact name, or a name that is its slug", () =>
  withContext(async (ctx) => {
    const names = [{ name: "cc0-1.0", slug: "cc0-1.0" }, { name: "CC0 1.0" }, { name: "CC0-1.0" }];
    for (const license of names) {
      const { licenseId } = await ensureLicense(ctx, license);
      assert.equal((await licenseRow(ctx, licenseId)).slug, "cc0-1.0");
    }
    assert.equal((await ctx.db.selectFrom("licenses").select("id").execute()).length, 5);
  }));

test("a slug wins over the name, and a name that says another license is reported", () =>
  withContext(async (ctx) => {
    const { licenseId, warnings } = await ensureLicense(ctx, { name: "CC0 1.0", slug: "mit" });
    assert.equal((await licenseRow(ctx, licenseId)).slug, "mit");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0] ?? "", /"MIT License".*"CC0 1\.0"/);
    for (const name of ["MIT License", "mit license", "MIT"]) {
      assert.deepEqual((await ensureLicense(ctx, { name, slug: "mit" })).warnings, []);
    }
  }));

test("a name never reaches a local license through the slug that was made for it", () =>
  withContext(async (ctx) => {
    const plus = await ensureLicense(ctx, {
      name: "Pro+",
      terms: { ai_training: { value: "yes" } },
    });
    assert.equal((await licenseRow(ctx, plus.licenseId)).slug, "pro");
    const plain = await ensureLicense(ctx, { name: "Pro" });
    assert.notEqual(plain.licenseId, plus.licenseId);
    assert.equal((await termsOf(ctx, plain.licenseId)).ai_training, "unknown");
  }));

test("a shared name shares a record, and each different term is reported and not applied", () =>
  withContext(async (ctx) => {
    const first = await ensureLicense(ctx, {
      name: "Example License",
      terms: { ai_training: { value: "no" }, modification: { value: "yes" } },
    });
    const second = await ensureLicense(ctx, {
      name: "Example License",
      terms: {
        ai_training: { value: "yes" },
        modification: { value: "yes" },
        resale_as_asset: { value: "no" },
        commercial_use: { value: "unknown" },
      },
    });
    assert.equal(second.licenseId, first.licenseId);
    assert.deepEqual(second.conflicts, [
      'The license "Example License" keeps "resale_as_asset" as "unknown", but the sidecar says "no".',
      'The license "Example License" keeps "ai_training" as "no", but the sidecar says "yes".',
    ]);
    assert.equal((await termsOf(ctx, first.licenseId)).ai_training, "no");
  }));

test("different names never share a record, even when their slugs would be equal", () =>
  withContext(async (ctx) => {
    const slugs: string[] = [];
    for (const name of ["許諾", "ライセンス", "License C", "License C++", "license c"]) {
      const { licenseId } = await ensureLicense(ctx, { name });
      slugs.push((await licenseRow(ctx, licenseId)).slug);
    }
    assert.deepEqual(slugs, ["untitled", "untitled-2", "license-c", "license-c-2", "license-c-3"]);
  }));
