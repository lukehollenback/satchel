import { statSync } from "node:fs";

import Database from "better-sqlite3";
import { Kysely, sql } from "kysely";
import { DEFAULT_MIGRATION_TABLE, Migrator } from "kysely/migration";
import { monotonicFactory } from "ulid";

import type { Actor, Context } from "../context.ts";
import { databaseEventSink } from "../query/events.ts";
import { ensureSearchIndex } from "../query/search-index.ts";
import { ImmediateSqliteDialect } from "./immediate-dialect.ts";
import { initialMigration } from "./migrations/0001-initial.ts";
import { browseMigration } from "./migrations/0002-browse.ts";
import { noticesMigration } from "./migrations/0003-notices.ts";
import { editingMigration } from "./migrations/0004-editing.ts";
import { policiesMigration } from "./migrations/0005-policies.ts";
import { backupMigration } from "./migrations/0006-backup.ts";
import { vendorsMigration } from "./migrations/0007-vendors.ts";
import type { DatabaseSchema } from "./schema.ts";
import { seedDatabase } from "./seeds.ts";

const BUSY_TIMEOUT_MS = 5000;
/** A search in a large library reads an index of 30 MB several times, so it has to fit in here. */
const CACHE_KIB = 64 * 1024;
const SEED_ACTOR: Actor = { source: "importer", name: "seed" };

// Migrations are registered in code, not read from a folder, so they also load when Node runs the
// .ts sources directly.
const MIGRATIONS = {
  "0001-initial": initialMigration,
  "0002-browse": browseMigration,
  "0003-notices": noticesMigration,
  "0004-editing": editingMigration,
  "0005-policies": policiesMigration,
  "0006-backup": backupMigration,
  "0007-vendors": vendorsMigration,
};

export interface OpenOptions {
  /** Called before the search index of a library is built, which can take a while. */
  readonly onIndexBuild?: () => void;
}

/**
 * Opens (creating if needed), migrates and seeds the database. ":memory:" is allowed. Migrations
 * and their records are committed together, so a process that dies on the way leaves a file that
 * the next start can finish (AC-A9). The command line holds the library lock meanwhile (spec §2).
 */
export async function openDatabase(
  file: string,
  { onIndexBuild }: OpenOptions = {},
): Promise<Kysely<DatabaseSchema>> {
  const db = openFile(file, {}, (sqlite) => {
    sqlite.pragma("foreign_keys = ON");
    if (file !== ":memory:") sqlite.pragma("journal_mode = WAL");
    // A commit is on the disk when it returns (spec §2). macOS needs the second one for that.
    sqlite.pragma("synchronous = FULL");
    sqlite.pragma("fullfsync = ON");
  });
  try {
    await assertNotNewer(db);
    const { error } = await new Migrator({
      db,
      provider: { getMigrations: async () => MIGRATIONS },
    }).migrateToLatest();
    if (error) {
      throw new Error("Could not migrate the database.", { cause: error });
    }
    await inTransaction(createContext(db, SEED_ACTOR), seedDatabase);
    await ensureSearchIndex(createContext(db, SEED_ACTOR), onIndexBuild);
  } catch (error) {
    await db.destroy();
    throw error;
  }
  return db;
}

/**
 * Opens the database without changing it, so it needs no lock and disturbs no other process. Gives
 * null when there is no database yet, or when its first migration has not finished. One that an
 * older version left is refused, because it can lack columns that are read (AC-A10).
 */
export async function openDatabaseForReading(file: string): Promise<Kysely<DatabaseSchema> | null> {
  if (statSync(file, { throwIfNoEntry: false }) === undefined) return null;
  const db = openFile(file, { readonly: true });
  try {
    const done = await listDoneMigrations(db);
    if (done.length > 0) {
      await assertNotNewer(db);
      if (Object.keys(MIGRATIONS).some((name) => !done.includes(name))) {
        throw new Error(
          "This library was last used by an older version of Satchel. Run satchel import or satchel watch once to update it. Nothing was changed.",
        );
      }
      return db;
    }
  } catch (error) {
    await db.destroy();
    throw error;
  }
  await db.destroy();
  return null;
}

/** A migration and its record are committed together, so a record means that its tables exist. */
async function listDoneMigrations(db: Kysely<DatabaseSchema>): Promise<readonly string[]> {
  const table = await sql`
    SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ${DEFAULT_MIGRATION_TABLE}
  `.execute(db);
  if (table.rows.length === 0) return [];
  const { rows } = await sql<{ name: string }>`
    SELECT name FROM ${sql.table(DEFAULT_MIGRATION_TABLE)}
  `.execute(db);
  return rows.map((row) => row.name);
}

/** Refuses a database with migrations that this version does not know (AC-A10). */
async function assertNotNewer(db: Kysely<DatabaseSchema>): Promise<void> {
  const done = await listDoneMigrations(db);
  if (done.every((name) => Object.hasOwn(MIGRATIONS, name))) return;
  throw new Error(
    "This library was made by a newer version of Satchel. Update Satchel to use it. Nothing was changed.",
  );
}

/**
 * Opens a file and sets it up. A pragma is the first thing that reads the file, so it fails when
 * the file is no database. The file is closed then, because Windows cannot replace an open one.
 */
function openFile(
  file: string,
  options: Database.Options,
  setUp: (database: Database.Database) => void = () => {},
): Kysely<DatabaseSchema> {
  // The timeout is set as the file is opened, so it covers the pragmas too.
  const database = new Database(file, { ...options, timeout: BUSY_TIMEOUT_MS });
  try {
    setUp(database);
    // A negative size is in KiB, and a positive one in pages.
    database.pragma(`cache_size = -${CACHE_KIB}`);
  } catch (error) {
    database.close();
    throw error;
  }
  return new Kysely<DatabaseSchema>({ dialect: new ImmediateSqliteDialect({ database }) });
}

export function createContext(db: Kysely<DatabaseSchema>, actor: Actor): Context {
  return { db, actor, now: () => new Date(), newId: monotonicFactory(), events: databaseEventSink };
}

/**
 * Runs `work` in a transaction that holds the write lock from its start, and hands it a context
 * whose `db` is that transaction. The single synchronous connection cannot start a second
 * transaction, so a context already inside one is joined instead: the outermost call commits or
 * rolls back for all of them.
 */
export async function inTransaction<T>(
  ctx: Context,
  work: (ctx: Context) => Promise<T>,
): Promise<T> {
  if (ctx.db.isTransaction) {
    return work(ctx);
  }
  return ctx.db.transaction().execute((transaction) => work({ ...ctx, db: transaction }));
}

/** Takes back the transaction of `rehearse`. */
class Rehearsed extends Error {}

/**
 * Runs `work` in a transaction that is always taken back, and gives what it found (spec §6.4).
 * Nothing that it writes is ever seen by others. Its events are not recorded either, so that it
 * does not matter what an event would cause.
 */
export async function rehearse<T>(ctx: Context, work: (ctx: Context) => Promise<T>): Promise<T> {
  if (ctx.db.isTransaction) throw new Error("A rehearsal cannot be a part of a transaction.");
  const results: T[] = [];
  try {
    await ctx.db.transaction().execute(async (transaction) => {
      const events = { record: async (): Promise<void> => {} };
      results.push(await work({ ...ctx, db: transaction, events }));
      throw new Rehearsed();
    });
  } catch (error) {
    if (!(error instanceof Rehearsed)) throw error;
  }
  return results[0] as T;
}

/**
 * Runs `read` so that all of its statements see one moment of the database, whatever other
 * processes commit meanwhile. It takes no write lock, so it waits for nobody and nobody for it.
 * `read` must not write. A context that is already in a transaction is joined.
 */
export async function inSnapshot<T>(ctx: Context, read: (ctx: Context) => Promise<T>): Promise<T> {
  if (ctx.db.isTransaction) {
    return read(ctx);
  }
  return ctx.db
    .transaction()
    .setAccessMode("read only")
    .execute((transaction) => read({ ...ctx, db: transaction }));
}
