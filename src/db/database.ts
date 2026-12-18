import Database from "better-sqlite3";
import { Kysely, SqliteDialect } from "kysely";
import { Migrator } from "kysely/migration";
import { monotonicFactory } from "ulid";

import type { Actor, Context } from "../context.ts";
import { databaseEventSink } from "../query/events.ts";
import { initialMigration } from "./migrations/0001-initial.ts";
import type { DatabaseSchema } from "./schema.ts";
import { seedDatabase } from "./seeds.ts";

const BUSY_TIMEOUT_MS = 5000;
const SEED_ACTOR: Actor = { source: "importer", name: "seed" };

// Migrations are registered in code, not read from a folder, so they also load when Node runs the
// .ts sources directly.
const MIGRATIONS = { "0001-initial": initialMigration };

/** Opens (creating if needed), migrates and seeds the database. ":memory:" is allowed. */
export async function openDatabase(file: string): Promise<Kysely<DatabaseSchema>> {
  const sqlite = new Database(file);
  sqlite.pragma("foreign_keys = ON");
  if (file !== ":memory:") {
    sqlite.pragma("journal_mode = WAL");
    sqlite.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
  }
  const db = new Kysely<DatabaseSchema>({ dialect: new SqliteDialect({ database: sqlite }) });
  try {
    const { error } = await new Migrator({
      db,
      provider: { getMigrations: async () => MIGRATIONS },
    }).migrateToLatest();
    if (error) {
      throw new Error("Could not migrate the database.", { cause: error });
    }
    await inTransaction(createContext(db, SEED_ACTOR), seedDatabase);
  } catch (error) {
    await db.destroy();
    throw error;
  }
  return db;
}

export function createContext(db: Kysely<DatabaseSchema>, actor: Actor): Context {
  return { db, actor, now: () => new Date(), newId: monotonicFactory(), events: databaseEventSink };
}

/**
 * Runs `work` in a transaction and hands it a context whose `db` is that transaction. The single
 * synchronous connection cannot start a second transaction, so a context already inside one is
 * joined instead: the outermost call commits or rolls back for all of them.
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
