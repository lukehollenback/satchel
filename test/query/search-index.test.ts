import assert from "node:assert/strict";
import { test } from "node:test";

import Database from "better-sqlite3";
import { sql } from "kysely";

import type { Context } from "../../src/context.ts";
import { inTransaction } from "../../src/db/database.ts";
import { getAsset } from "../../src/query/asset-details.ts";
import { insertPackContents } from "../../src/query/assets.ts";
import { assignLicense, createLicense } from "../../src/query/license-admin.ts";
import { createStagedPack } from "../../src/query/packs.ts";
import { countFacets } from "../../src/query/search.ts";
import { rebuildSearch, refreshPackSearch } from "../../src/query/search-index.ts";
import { replaceTags } from "../../src/query/tags.ts";
import { writeZip } from "../support/archives.ts";
import {
  generatedPack,
  generatedSidecar,
  seededRandom,
  wordFor,
} from "../support/generated-packs.ts";
import { mergeShown, splitShown } from "../support/grouping.ts";
import {
  archiveRows,
  type ImportLibrary,
  scanAndImport,
  withImportLibrary,
} from "../support/importing.ts";
import { killWhileOpening } from "../support/killed-process.ts";
import { openDatabaseFolder } from "../support/library.ts";
import { confirmShown, editShown, licenseIdOf, PAGES_ALLOWED } from "../support/licenses.ts";
import { withQueryHook, writtenTable } from "../support/query-hook.ts";
import { sidecarJson, writeSidecar } from "../support/sidecars.ts";

const LICENSES = ["MIT License", "CC0 1.0"];

/** Everything in the index by asset, with each word and its place, but without row numbers. */
async function readIndex({ db }: Context) {
  await sql`
    CREATE VIRTUAL TABLE IF NOT EXISTS temp.indexed_words
    USING fts5vocab('main', 'assets_fts', 'instance')
  `.execute(db);
  const words = await sql<{ doc: number; col: string; offset: number; term: string }>`
    SELECT doc, col, offset, term FROM temp.indexed_words ORDER BY doc, col, offset
  `.execute(db);
  const wordsByRow = Map.groupBy(words.rows, (row) => row.doc);
  const rows = await db.selectFrom("asset_search").selectAll().orderBy("asset_id").execute();
  return {
    assets: rows.map((row) => ({
      asset: row.asset_id,
      pack: row.pack_id,
      facts: [row.kind, row.status, row.license_state, row.name_key, row.has_preview],
      license: row.license_id,
      words: (wordsByRow.get(row.row_no) ?? []).map(({ col, offset, term }) => [col, offset, term]),
    })),
    // Text that belongs to no asset would be found and then lead nowhere.
    orphans: [...wordsByRow.keys()].filter((doc) => !rows.some((row) => row.row_no === doc)),
  };
}

async function assertEqualsRebuild(ctx: Context, step: string) {
  const kept = await readIndex(ctx);
  await rebuildSearch(ctx);
  const rebuilt = await readIndex(ctx);
  assert.deepEqual(kept, rebuilt, step);
  assert.deepEqual(kept.orphans, [], step);
  const { count } = await ctx.db
    .selectFrom("assets")
    .select((eb) => eb.fn.countAll<number>().as("count"))
    .executeTakeFirstOrThrow();
  assert.equal(kept.assets.length, count, step);
  return kept;
}

const sidecarFor = (seed: number, paths: readonly string[], pack: Record<string, unknown>) => {
  const sidecar = generatedSidecar(seededRandom(seed), paths, LICENSES);
  return { ...sidecar, pack: { ...(sidecar.pack as object), ...pack } };
};

test("AC-Q8 the index equals a rebuild after import, sidecar, regroup, tag and license changes", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    const packs = await Promise.all(
      Array.from({ length: 24 }, async (_, n) => {
        const files = await generatedPack(wordFor(n));
        return { zip: `${wordFor(n)}.zip`, files, paths: Object.keys(files) };
      }),
    );
    for (const [n, { zip, files, paths }] of packs.entries()) {
      await writeZip(await lib.inDownloads(zip), files);
      if (n % 2 === 0) await writeSidecar(lib, zip, sidecarFor(n, paths, { tags: ["early"] }));
    }
    await scanAndImport(lib);
    const imported = await assertEqualsRebuild(ctx, "after the import");

    for (const [n, { zip, paths }] of packs.entries()) {
      if (n % 2 === 0) continue;
      const pack = { name: `Renamed ${n}`, collection: "Late", tags: ["late"] };
      await writeSidecar(lib, zip, sidecarFor(100 + n, paths, pack));
    }
    await scanAndImport(lib);
    const described = await assertEqualsRebuild(ctx, "after late sidecars");
    assert.notEqual(described.assets.length, imported.assets.length, "Some were regrouped.");
    const states = new Set(described.assets.map((asset) => asset.facts[2]));
    assert.ok(states.has("proposed") && states.has("unknown"), "Licenses differ.");

    const { id, pack_id } = await ctx.db
      .selectFrom("assets")
      .select(["id", "pack_id"])
      .orderBy("id")
      .executeTakeFirstOrThrow();
    await inTransaction(ctx, async (tx) => {
      await replaceTags(tx, "asset", [
        { id, tags: ["by hand"], source: "human", confidence: null },
      ]);
      await refreshPackSearch(tx, pack_id);
    });
    const tagged = await assertEqualsRebuild(ctx, "after a new tag");
    assert.notDeepEqual(tagged, described);
  }));

test("AC-Q8 the index equals a rebuild after licenses are assigned, confirmed and edited", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    for (let n = 0; n < 12; n += 1) {
      const files = await generatedPack(wordFor(n));
      await writeZip(await lib.inDownloads(`${wordFor(n)}.zip`), files);
      await writeSidecar(lib, `${wordFor(n)}.zip`, sidecarFor(n, Object.keys(files), {}));
    }
    await scanAndImport(lib);
    const imported = await assertEqualsRebuild(ctx, "after the import");
    const statesOf = ({ assets }: typeof imported, packId: string) =>
      new Set(assets.filter(({ pack }) => pack === packId).map(({ facts }) => facts[2]));
    const packIds = [...new Set(imported.assets.map(({ pack }) => pack))];
    const mit = await licenseIdOf(ctx, "mit");
    const given = packIds.slice(0, 6);

    // The text of a pack can be large, so a change of licenses must not write it again.
    let texts = 0;
    const counting = withQueryHook(ctx, {
      before: (node) => {
        if (writtenTable(node) === "assets_fts") texts += 1;
      },
    });
    await assignLicense(counting, given, mit, PAGES_ALLOWED);
    const assigned = await assertEqualsRebuild(ctx, "after an assignment");
    assert.notDeepEqual(assigned, imported);

    await confirmShown(counting, mit, given);
    const confirmed = await assertEqualsRebuild(ctx, "after a confirmation");
    assert.ok(given.every((id) => statesOf(confirmed, id).has("confirmed")));
    const others = packIds.slice(6);
    assert.ok(others.every((id) => !statesOf(confirmed, id).has("confirmed")));
    assert.ok(
      given.some((id) => statesOf(confirmed, id).size > 1),
      "Some assets have another license of their own.",
    );

    const local = await editShown(counting, mit, { ai_training: { value: "no" } });
    assert.notEqual(local, mit);
    await createLicense(counting, { name: "Example License" });
    const edited = await assertEqualsRebuild(ctx, "after an edit");
    // Everything that had the curated license has the local copy now (AC-L6).
    const moved = confirmed.assets.map((asset) =>
      asset.license === mit ? { ...asset, license: local } : asset,
    );
    assert.deepEqual(edited.assets, moved);
    assert.notDeepEqual(moved, confirmed.assets);

    await assignLicense(counting, given.slice(0, 2), mit, PAGES_ALLOWED);
    const dropped = await assertEqualsRebuild(ctx, "after a dropped confirmation");
    assert.notDeepEqual(dropped, confirmed);
    assert.equal(texts, 0);
  }));

test("AC-Q8 the index equals a rebuild after splits and merges", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    for (const word of ["one", "two"]) {
      await writeZip(await lib.inDownloads(`${word}.zip`), await generatedPack(word));
    }
    await scanAndImport(lib);
    const imported = await assertEqualsRebuild(ctx, "after the import");
    const animation = imported.assets.find(({ facts }) => facts[0] === "animation");
    const id = animation?.asset ?? "";
    const word = (await getAsset(ctx, id)).files[0]?.path.split("/")[0];
    let texts = 0;
    const counting = withQueryHook(ctx, {
      before: (node) => {
        if (writtenTable(node) === "assets_fts") texts += 1;
      },
    });
    const part = await splitShown(counting, id, [`${word}/Walk_03.png`], "Strange Pose");
    const split = await assertEqualsRebuild(ctx, "after a split");
    assert.equal(split.assets.length, imported.assets.length + 1);
    const { total } = await countFacets(ctx, { query: "strange pose" });
    assert.equal(total, 1);
    await mergeShown(counting, id, [part]);
    const merged = await assertEqualsRebuild(ctx, "after a merge");
    assert.equal(merged.assets.length, imported.assets.length);
    assert.equal((await countFacets(ctx, { query: "strange pose" })).total, 0);
    assert.equal(texts, 2, "Each change writes the pack once.");
  }));

/** Imports one pack and gives the number of times that its text was written to the index. */
async function countIndexing(lib: ImportLibrary): Promise<number> {
  let count = 0;
  const ctx = withQueryHook(lib.ctx, {
    before: (node) => {
      if (writtenTable(node) === "assets_fts") count += 1;
    },
  });
  await scanAndImport({ ...lib, ctx });
  return count;
}

test("AC-Q8 an import indexes its pack once, with and without a sidecar", () =>
  withImportLibrary(async (lib) => {
    await writeZip(await lib.inDownloads("plain.zip"), await generatedPack("plain"));
    assert.equal(await countIndexing(lib), 1);
    await writeZip(await lib.inDownloads("other.zip"), await generatedPack("other"));
    await writeSidecar(lib, "other.zip", sidecarJson({ name: "Other", tags: ["one"] }));
    assert.equal(await countIndexing(lib), 1);
    assert.equal((await archiveRows(lib.ctx)).length, 2);
  }));

test("AC-Q8 a change that fails leaves the index as it was", () =>
  withImportLibrary(async (lib) => {
    await writeZip(await lib.inDownloads("plain.zip"), await generatedPack("plain"));
    await scanAndImport(lib);
    const before = await readIndex(lib.ctx);
    const packId = before.assets[0]?.pack ?? "";
    await assert.rejects(
      inTransaction(lib.ctx, async (tx) => {
        await tx.db.updateTable("packs").set({ name: "Lost" }).where("id", "=", packId).execute();
        await refreshPackSearch(tx, packId);
        throw new Error("stopped");
      }),
      /stopped/,
    );
    assert.deepEqual(await readIndex(lib.ctx), before);
  }));

/** Uses the file without Satchel, and closes it also when `use` fails. */
function withSqlite(file: string, use: (sqlite: Database.Database) => void): void {
  const sqlite = new Database(file);
  try {
    use(sqlite);
  } finally {
    sqlite.close();
  }
}

/** All of them came later than the index. */
function dropTriggers(sqlite: Database.Database): string {
  const named = sqlite.prepare("SELECT name FROM sqlite_schema WHERE type = 'trigger'").pluck();
  return named
    .all()
    .map((name) => `DROP TRIGGER ${name};`)
    .join(" ");
}

/** Turns a library back into one of milestone 1, which had its packs but nothing to search. */
function removeIndex(file: string): void {
  withSqlite(file, (sqlite) =>
    sqlite.exec(`
    DROP TABLE asset_search; DROP TABLE assets_fts; DROP TABLE inbox_dismissals;
    DROP TABLE policies;
    ${dropTriggers(sqlite)}
    ALTER TABLE packs DROP COLUMN vendor_id; DROP TABLE vendors;
    ALTER TABLE packs ADD COLUMN vendor TEXT;
    DROP TABLE preview_failures; DROP TABLE license_copy_attempts;
    ALTER TABLE packs DROP COLUMN confirmed_copy_id;
    ALTER TABLE assets DROP COLUMN confirmed_copy_id;
    ALTER TABLE assets DROP COLUMN grouped_by;
    ALTER TABLE archives DROP COLUMN held_files;
    ALTER TABLE archives DROP COLUMN held_same_files;
    ALTER TABLE archives DROP COLUMN sidecar_listed;
    ALTER TABLE archives DROP COLUMN sidecar_noted_at;
    ALTER TABLE archives DROP COLUMN failed_at;
    ALTER TABLE license_evidence DROP COLUMN is_address_only;
    ALTER TABLE jobs DROP COLUMN next_payload;
    DROP TABLE license_copies; DROP TABLE former_names;
    DROP INDEX asset_tags_tag_id; DROP INDEX assets_license_id;
    DROP INDEX license_evidence_pack_id; DROP INDEX events_entity_id;
    DROP INDEX files_missing;
    ALTER TABLE files DROP COLUMN gone_at;
    ALTER TABLE packs DROP COLUMN ready_at;
    ALTER TABLE packs DROP COLUMN revision;
    ALTER TABLE archives DROP COLUMN sidecar_claims_at;
    ALTER TABLE archives DROP COLUMN sidecar_trust;
    ALTER TABLE archives DROP COLUMN sidecar_hidden;
    ALTER TABLE archives DROP COLUMN sidecar_replaced;
    ALTER TABLE archives DROP COLUMN sidecar_writing;
    DROP TABLE sidecar_exports; DROP TABLE sidecar_export_packs;
    DELETE FROM kysely_migration WHERE name <> '0001-initial';
    PRAGMA user_version = 0;
  `),
  );
}

test("AC-Q8 AC-A9 a library from before the index gets it at the next start, also after a kill", async (t) => {
  const { file, open } = await openDatabaseFolder(t);
  const ctx = await open();
  for (const name of ["First", "Second"]) {
    const packId = await createStagedPack(ctx, name, name);
    const path = `${name}/stone_wall.png`;
    await insertPackContents(
      ctx,
      packId,
      [
        {
          name: "Stone Wall",
          kind: "sprite",
          status: "imported",
          primary: path,
          members: [{ path, frameIndex: null, form: null }],
        },
      ],
      [
        {
          path,
          sha256: name,
          size: 1,
          mime: "image/png",
          width: 8,
          height: 8,
          durationMs: null,
          frameCount: null,
          references: [],
        },
      ],
    );
  }
  await ctx.db.destroy();
  removeIndex(file);

  // It dies while it indexes the second pack, so the first one was already written.
  await killWhileOpening(file, 'insert into "assets_fts"', 2);
  withSqlite(file, (sqlite) => {
    assert.equal(sqlite.pragma("user_version", { simple: true }), 0);
    assert.equal(sqlite.prepare("SELECT count(*) FROM asset_search").pluck().get(), 0);
  });

  const { assets, orphans } = await readIndex(await open());
  assert.equal(assets.length, 2);
  assert.ok(assets.every((asset) => asset.words.some(([, , term]) => term === "stonewall")));
  assert.deepEqual(orphans, []);
});
