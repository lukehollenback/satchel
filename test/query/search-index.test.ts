import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import Database from "better-sqlite3";
import { sql } from "kysely";

import type { Context } from "../../src/context.ts";
import { createContext, inTransaction, openDatabase } from "../../src/db/database.ts";
import { insertPackContents } from "../../src/query/assets.ts";
import { assignLicense, createLicense } from "../../src/query/license-admin.ts";
import { createStagedPack } from "../../src/query/packs.ts";
import { rebuildSearch, refreshPackSearch } from "../../src/query/search-index.ts";
import { replaceTags } from "../../src/query/tags.ts";
import { writeZip } from "../support/archives.ts";
import {
  generatedPack,
  generatedSidecar,
  seededRandom,
  wordFor,
} from "../support/generated-packs.ts";
import {
  archiveRows,
  type ImportLibrary,
  scanAndImport,
  withImportLibrary,
} from "../support/importing.ts";
import { TEST_PERSON } from "../support/library.ts";
import { confirmShown, editShown, licenseIdOf } from "../support/licenses.ts";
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
    await assignLicense(counting, given, mit);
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
    assert.deepEqual(await assertEqualsRebuild(ctx, "after an edit"), confirmed);

    await assignLicense(counting, given.slice(0, 2), mit);
    const dropped = await assertEqualsRebuild(ctx, "after a dropped confirmation");
    assert.notDeepEqual(dropped, confirmed);
    assert.equal(texts, 0);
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

/** Turns a library back into one of milestone 1, which had its packs but nothing to search. */
function removeIndex(file: string): void {
  const sqlite = new Database(file);
  sqlite.exec(`
    DROP TABLE asset_search; DROP TABLE assets_fts; DROP TABLE inbox_dismissals;
    DROP TABLE preview_failures; DROP TABLE license_copy_attempts;
    ALTER TABLE packs DROP COLUMN confirmed_copy_id;
    ALTER TABLE assets DROP COLUMN confirmed_copy_id;
    ALTER TABLE assets DROP COLUMN grouped_by;
    ALTER TABLE license_evidence DROP COLUMN is_address_only;
    DROP TABLE license_copies;
    DROP INDEX asset_tags_tag_id;
    DELETE FROM kysely_migration WHERE name = '0002-browse';
    PRAGMA user_version = 0;
  `);
  sqlite.close();
}

test("AC-Q8 AC-A9 a library from before the index gets it at the next start, also after a kill", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "satchel-index-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const file = join(folder, "satchel.sqlite");
  const db = await openDatabase(file);
  const ctx = createContext(db, TEST_PERSON);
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
  await db.destroy();
  removeIndex(file);

  const databaseUrl = new URL("../../src/db/database.ts", import.meta.url).href;
  const script = `import Database from ${JSON.stringify(import.meta.resolve("better-sqlite3"))};
    import { openDatabase } from ${JSON.stringify(databaseUrl)};
    const { prepare } = Database.prototype;
    let texts = 0;
    Database.prototype.prepare = function (text) {
      if (text.startsWith('insert into "assets_fts"') && ++texts === 2) {
        process.kill(process.pid, "SIGKILL");
      }
      return prepare.call(this, text);
    };
    await openDatabase(${JSON.stringify(file)});`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    stdio: "inherit",
  });
  const [, signal] = await once(child, "exit");
  assert.equal(signal, "SIGKILL", "It died while it indexed the second pack.");

  const reopened = await openDatabase(file);
  t.after(() => reopened.destroy());
  const { assets, orphans } = await readIndex(createContext(reopened, TEST_PERSON));
  assert.equal(assets.length, 2);
  assert.ok(assets.every((asset) => asset.words.some(([, , term]) => term === "stonewall")));
  assert.deepEqual(orphans, []);
});
