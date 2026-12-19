import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import Database from "better-sqlite3";
import { Kysely, SqliteDialect, sql } from "kysely";
import { Migrator } from "kysely/migration";

import {
  createContext,
  inTransaction,
  openDatabase,
  openDatabaseForReading,
} from "../../src/db/database.ts";
import { initialMigration } from "../../src/db/migrations/0001-initial.ts";
import { browseMigration } from "../../src/db/migrations/0002-browse.ts";
import { noticesMigration } from "../../src/db/migrations/0003-notices.ts";
import { editingMigration } from "../../src/db/migrations/0004-editing.ts";
import { killWhileOpening } from "../support/killed-process.ts";
import { openTestLibrary, TEST_PERSON } from "../support/library.ts";

const TERM_KEYS = [
  "commercial_use",
  "modification",
  "attribution_required",
  "redistribute_source",
  "resale_as_asset",
  "ai_training",
  "ai_generation_input",
  "engine_restricted",
  "seat_limited",
  "project_limited",
];
const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/** Leaves out virtual tables, such as a search index, and the ones that SQLite keeps for them. */
async function userTables(db: Awaited<ReturnType<typeof openDatabase>>): Promise<string[]> {
  const result = await sql<{ name: string }>`
    SELECT name FROM pragma_table_list
    WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'kysely_%'
    ORDER BY name`.execute(db);
  return result.rows.map((row) => row.name);
}

async function withLibrary(
  run: (lib: Awaited<ReturnType<typeof openTestLibrary>>) => Promise<void>,
) {
  const lib = await openTestLibrary();
  try {
    await run(lib);
  } finally {
    await lib.close();
  }
}

test("creates every table", () =>
  withLibrary(async ({ ctx }) => {
    const tables = await userTables(ctx.db);
    for (const expected of [
      "collections",
      "packs",
      "archives",
      "archive_copies",
      "assets",
      "files",
      "tags",
      "pack_tags",
      "asset_tags",
      "provenance",
      "licenses",
      "license_terms",
      "term_definitions",
      "entitlements",
      "license_evidence",
      "events",
      "users",
      "jobs",
      "license_copies",
      "license_copy_attempts",
      "inbox_dismissals",
      "preview_failures",
      "asset_search",
      "policies",
      "sidecar_exports",
      "sidecar_export_packs",
    ]) {
      assert.ok(tables.includes(expected), `Missing table ${expected}.`);
    }
  }));

test("AC-D1 every table carries the four audit columns and ids are ULIDs", () =>
  withLibrary(async ({ ctx }) => {
    for (const table of await userTables(ctx.db)) {
      const columns = await sql<{ name: string }>`
        SELECT name FROM pragma_table_info(${table})`.execute(ctx.db);
      const names = columns.rows.map((row) => row.name);
      for (const audit of ["created_at", "created_by", "updated_at", "updated_by"]) {
        assert.ok(names.includes(audit), `${table} lacks ${audit}.`);
      }
      const ids = await sql<{ id: string }>`SELECT id FROM ${sql.table(table)}`.execute(ctx.db);
      for (const row of ids.rows) {
        assert.match(row.id, ULID_PATTERN, `${table} has a bad id.`);
      }
    }
  }));

test("seeds the term definitions, the owner and five curated licenses with all ten terms", () =>
  withLibrary(async ({ ctx }) => {
    const definitions = await ctx.db.selectFrom("term_definitions").select("key").execute();
    assert.deepEqual(definitions.map((row) => row.key).sort(), [...TERM_KEYS].sort());

    const owners = await ctx.db.selectFrom("users").select("role").execute();
    assert.deepEqual(
      owners.map((row) => row.role),
      ["owner"],
    );

    const licenses = await ctx.db
      .selectFrom("licenses")
      .select(["id", "slug", "spdx_id", "is_curated"])
      .orderBy("slug")
      .execute();
    assert.deepEqual(
      licenses.map((row) => row.slug),
      ["cc-by-4.0", "cc-by-sa-4.0", "cc0-1.0", "mit", "ofl-1.1"],
    );
    for (const license of licenses) {
      assert.equal(license.is_curated, 1);
      const terms = await ctx.db
        .selectFrom("license_terms")
        .select("term_key")
        .where("license_id", "=", license.id)
        .execute();
      assert.deepEqual(terms.map((row) => row.term_key).sort(), [...TERM_KEYS].sort());
    }
  }));

test("seeds CC0 as permitting AI training and CC BY as leaving it unknown", () =>
  withLibrary(async ({ ctx }) => {
    async function value(slug: string, term: string): Promise<string | undefined> {
      const row = await ctx.db
        .selectFrom("license_terms")
        .innerJoin("licenses", "licenses.id", "license_terms.license_id")
        .select("license_terms.value")
        .where("licenses.slug", "=", slug)
        .where("license_terms.term_key", "=", term)
        .executeTakeFirst();
      return row?.value;
    }
    assert.equal(await value("cc0-1.0", "ai_training"), "yes");
    assert.equal(await value("cc-by-4.0", "ai_training"), "unknown");
    assert.equal(await value("cc-by-4.0", "attribution_required"), "yes");
    assert.equal(await value("mit", "seat_limited"), "no");
  }));

test("seeds the notes on the licenses that carry them", () =>
  withLibrary(async ({ ctx }) => {
    const rows = await ctx.db
      .selectFrom("license_terms")
      .innerJoin("licenses", "licenses.id", "license_terms.license_id")
      .select(["licenses.slug", "license_terms.term_key", "license_terms.note"])
      .where("license_terms.note", "is not", null)
      .orderBy("licenses.slug")
      .orderBy("license_terms.term_key")
      .execute();
    assert.deepEqual(rows, [
      {
        slug: "cc-by-sa-4.0",
        term_key: "modification",
        note: "Adaptations must use the same license.",
      },
      {
        slug: "mit",
        term_key: "attribution_required",
        note: "The copyright and license notice must be included.",
      },
      {
        slug: "ofl-1.1",
        term_key: "attribution_required",
        note: "The copyright notice and license must accompany the font files.",
      },
      {
        slug: "ofl-1.1",
        term_key: "resale_as_asset",
        note: "Fonts may be bundled but not sold by themselves.",
      },
    ]);
  }));

test("reopening a database file migrates and seeds only once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "satchel-db-"));
  try {
    const file = join(dir, "satchel.sqlite");
    const first = await openDatabase(file);
    await first.destroy();
    const second = await openDatabase(file);
    try {
      const migrations = await sql<{ name: string }>`SELECT name FROM kysely_migration`.execute(
        second,
      );
      assert.deepEqual(
        migrations.rows.map((row) => row.name),
        [
          "0001-initial",
          "0002-browse",
          "0003-notices",
          "0004-editing",
          "0005-policies",
          "0006-backup",
          "0007-vendors",
        ],
      );
      assert.equal((await second.selectFrom("licenses").select("id").execute()).length, 5);
      assert.equal((await second.selectFrom("users").select("id").execute()).length, 1);
      assert.equal((await second.selectFrom("term_definitions").select("id").execute()).length, 10);
      const journal = await sql<{ journal_mode: string }>`PRAGMA journal_mode`.execute(second);
      assert.equal(journal.rows[0]?.journal_mode, "wal");
    } finally {
      await second.destroy();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the database rejects a bad status and enforces foreign keys", () =>
  withLibrary(async ({ ctx }) => {
    const audit = {
      created_at: "2026-01-01T00:00:00.000Z",
      created_by: "human:t",
      updated_at: "2026-01-01T00:00:00.000Z",
      updated_by: "human:t",
    };
    await assert.rejects(
      ctx.db
        .insertInto("packs")
        .values({
          id: ctx.newId(),
          name: "P",
          slug: "p",
          root_path: "p",
          status: "bogus",
          ...audit,
        })
        .execute(),
      /CHECK/,
    );
    await assert.rejects(
      ctx.db
        .insertInto("assets")
        .values({
          id: ctx.newId(),
          pack_id: ctx.newId(),
          name: "A",
          kind: "sprite",
          ...audit,
        })
        .execute(),
      /FOREIGN KEY/,
    );
  }));

test("inTransaction commits on success and rolls back on failure", () =>
  withLibrary(async ({ ctx }) => {
    const countCollections = async () =>
      (await ctx.db.selectFrom("collections").select("id").execute()).length;
    const insert = (inner: typeof ctx, slug: string) =>
      inner.db
        .insertInto("collections")
        .values({
          id: inner.newId(),
          name: slug,
          slug,
          created_at: "x",
          created_by: "x",
          updated_at: "x",
          updated_by: "x",
        })
        .execute();

    await inTransaction(ctx, (inner) => insert(inner, "kept"));
    await assert.rejects(
      inTransaction(ctx, async (inner) => {
        await insert(inner, "lost");
        throw new Error("boom");
      }),
      /boom/,
    );
    assert.equal(await countCollections(), 1);
  }));

test("inTransaction joins an outer transaction so a nested failure rolls everything back", () =>
  withLibrary(async ({ ctx }) => {
    const insert = (inner: typeof ctx, slug: string) =>
      inner.db
        .insertInto("collections")
        .values({
          id: inner.newId(),
          name: slug,
          slug,
          created_at: "x",
          created_by: "x",
          updated_at: "x",
          updated_by: "x",
        })
        .execute();

    await assert.rejects(
      inTransaction(ctx, async (outer) => {
        await insert(outer, "outer");
        await inTransaction(outer, async (nested) => {
          assert.equal(nested.db.isTransaction, true);
          await insert(nested, "nested");
        });
        throw new Error("late");
      }),
      /late/,
    );
    assert.equal((await ctx.db.selectFrom("collections").select("id").execute()).length, 0);
  }));

test("createContext produces monotonic ULIDs", () =>
  withLibrary(async ({ ctx }) => {
    const other = createContext(ctx.db, TEST_PERSON);
    const ids = Array.from({ length: 50 }, () => other.newId());
    assert.deepEqual([...ids].sort(), ids);
    assert.equal(new Set(ids).size, 50);
  }));

async function withFolder(work: (folder: string) => Promise<void>): Promise<void> {
  const folder = await mkdtemp(join(tmpdir(), "satchel-db-"));
  try {
    await work(folder);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

test("AC-A8 a transaction holds the write lock from its first moment", () =>
  withFolder(async (folder) => {
    const file = join(folder, "satchel.sqlite");
    const db = await openDatabase(file);
    const other = new Database(file, { timeout: 0 });
    try {
      // Without this, one that reads first fails at its first write if another process wrote
      // meanwhile, and no busy timeout can help.
      await inTransaction(createContext(db, TEST_PERSON), async () => {
        assert.throws(() => other.exec("BEGIN IMMEDIATE"), { code: "SQLITE_BUSY" });
      });
      other.exec("BEGIN IMMEDIATE; COMMIT");
    } finally {
      other.close();
      await db.destroy();
    }
  }));

test("a database opened for reading shows what is there and refuses to change it", () =>
  withFolder(async (folder) => {
    const file = join(folder, "satchel.sqlite");
    const writer = await openDatabase(file);
    const reader = await openDatabaseForReading(file);
    assert.ok(reader);
    try {
      assert.equal((await reader.selectFrom("licenses").select("id").execute()).length, 5);
      await assert.rejects(reader.deleteFrom("licenses").execute(), /readonly/);
    } finally {
      await reader.destroy();
      await writer.destroy();
    }
  }));

test("opening a database for reading gives null when nothing is set up, and creates nothing", () =>
  withFolder(async (folder) => {
    assert.equal(await openDatabaseForReading(join(folder, "data", "satchel.sqlite")), null);
    assert.equal(await openDatabaseForReading(join(folder, "satchel.sqlite")), null);
    assert.deepEqual(await readdir(folder), []);

    // A process that is just creating the database has made the file, but not all of its tables.
    await writeFile(join(folder, "empty.sqlite"), "");
    assert.equal(await openDatabaseForReading(join(folder, "empty.sqlite")), null);
    assert.deepEqual(await readdir(folder), ["empty.sqlite"]);
    const half = new Database(join(folder, "half.sqlite"));
    half.exec("CREATE TABLE kysely_migration (name TEXT); CREATE TABLE archives (id TEXT)");
    half.close();
    assert.equal(await openDatabaseForReading(join(folder, "half.sqlite")), null);
  }));

test("a file that is no database is closed again when opening it fails", (t) =>
  withFolder(async (folder) => {
    const file = join(folder, "satchel.sqlite");
    await writeFile(file, "This is not a database. ".repeat(500));
    const opened = new Set<Database.Database>();
    const { pragma } = Database.prototype;
    t.mock.method(Database.prototype, "pragma", function (this: Database.Database, ...args: []) {
      opened.add(this);
      return Reflect.apply(pragma, this, args);
    });
    await assert.rejects(openDatabaseForReading(file), /not a database/);
    await assert.rejects(openDatabase(file), /not a database/);
    // Windows refuses to replace a file that is still open.
    assert.deepEqual(
      [...opened].map((database) => database.open),
      [false, false],
    );
  }));

/** Opens the database and checks that it is whole: every table is there and can be used. */
async function assertOpensWhole(file: string): Promise<void> {
  const db = await openDatabase(file);
  try {
    assert.equal((await userTables(db)).length, 28);
    assert.equal((await db.selectFrom("licenses").select("id").execute()).length, 5);
    assert.deepEqual(await db.selectFrom("jobs").selectAll().execute(), []);
  } finally {
    await db.destroy();
  }
}

/** The tables of a database as it is on disk, without migrating it first. */
function tablesOnDisk(file: string): unknown[] {
  const sqlite = new Database(file);
  try {
    return sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'kysely_%'")
      .pluck()
      .all();
  } finally {
    sqlite.close();
  }
}

test("AC-A9 a migration that fails halfway leaves nothing, and the next open succeeds", () =>
  withFolder(async (folder) => {
    const file = join(folder, "satchel.sqlite");
    // The migration creates this table last, so every other one exists by the time it fails.
    const sqlite = new Database(file);
    sqlite.exec("CREATE TABLE jobs (id TEXT)");
    sqlite.close();
    await assert.rejects(openDatabase(file), /Could not migrate the database/);
    assert.deepEqual(tablesOnDisk(file), ["jobs"]);

    const repaired = new Database(file);
    repaired.exec("DROP TABLE jobs");
    repaired.close();
    await assertOpensWhole(file);
  }));

/** A library as the version before backups left it. */
async function createLibraryBeforeBackups(file: string): Promise<void> {
  const db = new Kysely<unknown>({ dialect: new SqliteDialect({ database: new Database(file) }) });
  const migrations = {
    "0001-initial": initialMigration,
    "0002-browse": browseMigration,
    "0003-notices": noticesMigration,
    "0004-editing": editingMigration,
  };
  try {
    const provider = { getMigrations: async () => migrations };
    const { error } = await new Migrator({ db, provider }).migrateToLatest();
    assert.equal(error, undefined);
  } finally {
    await db.destroy();
  }
}

test("AC-S33 a sidecar that an older version applied is one whose claims nobody knows", () =>
  withFolder(async (folder) => {
    const file = join(folder, "satchel.sqlite");
    await createLibraryBeforeBackups(file);
    const sqlite = new Database(file);
    const add = sqlite.prepare(`
      INSERT INTO archives (id, path, sha256, size, first_seen_at, sidecar_sha256,
        created_at, created_by, updated_at, updated_by)
      VALUES (@name, @name, @name, 1, @at, @sidecar, @at, 'importer:t', @at, 'importer:t')`);
    const at = "2026-01-01T00:00:00.000Z";
    add.run({ name: "applied", sidecar: "c1", at });
    add.run({ name: "without", sidecar: null, at });
    sqlite.close();

    const db = await openDatabase(file);
    try {
      const rows = db.selectFrom("archives").select(["id", "sidecar_trust", "sidecar_claims_at"]);
      assert.deepEqual(await rows.orderBy("id").execute(), [
        { id: "applied", sidecar_trust: "unknown", sidecar_claims_at: null },
        { id: "without", sidecar_trust: null, sidecar_claims_at: null },
      ]);
    } finally {
      await db.destroy();
    }
  }));

test("AC-A9 a process killed inside a migration leaves nothing, and the next open succeeds", () =>
  withFolder(async (folder) => {
    const file = join(folder, "satchel.sqlite");
    await killWhileOpening(file, "CREATE TABLE jobs");
    assert.deepEqual(tablesOnDisk(file), []);
    await assertOpensWhole(file);
  }));

test("AC-I28 a commit is on the disk when it returns, also on macOS", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "satchel-durable-"));
  const db = await openDatabase(join(folder, "library.sqlite"));
  t.after(async () => {
    await db.destroy();
    await rm(folder, { recursive: true, force: true });
  });
  // 2 is FULL. A WAL database opens with 1, which can lose the last commits in a power loss.
  const synchronous = await sql`PRAGMA synchronous`.execute(db);
  assert.deepEqual(synchronous.rows, [{ synchronous: 2 }]);
  const fullfsync = await sql`PRAGMA fullfsync`.execute(db);
  assert.deepEqual(fullfsync.rows, [{ fullfsync: 1 }]);
});
