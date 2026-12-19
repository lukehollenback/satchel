import { sql } from "kysely";

import type { Context } from "../context.ts";
import { inSnapshot } from "../db/database.ts";

/**
 * Enough for one person with a few tabs, because a search with a query keeps two. A count can take
 * almost 3 MiB with 1,400 packs, so more would cost much memory for little.
 */
const MAX_REMEMBERED = 8;

/** How often a read is done without a snapshot, before others have changed the library too often. */
const MAX_TRIES = 2;

interface Remembered {
  /** What the database was like just before the results were read. */
  readonly state: string;
  /** By key, with the one used last at the end. */
  readonly results: Map<string, Promise<unknown>>;
}

/** The results of each connection. */
const rememberedBy = new WeakMap<Context["db"], Remembered>();

/**
 * Gives the result of `read` again for the same key, as long as nothing in the database has
 * changed. Two callers at the same time share one read. The key has to name everything that the
 * result depends on apart from the database.
 *
 * Inside a transaction everything is read anew, because undoing a part of one brings back older
 * data without a sign of it.
 */
export async function remember<T>(ctx: Context, key: string, read: () => Promise<T>): Promise<T> {
  if (ctx.db.isTransaction) return read();
  // Taken before reading, so a change in between makes the result look old and never too new.
  const state = await readState(ctx);
  let remembered = rememberedBy.get(ctx.db);
  if (remembered?.state !== state) {
    // No older result can be used again, so all of them go at once.
    remembered = { state, results: new Map() };
    rememberedBy.set(ctx.db, remembered);
  }
  const { results } = remembered;

  const result = results.get(key) ?? read();
  results.delete(key);
  results.set(key, result);
  const [oldest] = results.keys();
  if (results.size > MAX_REMEMBERED && oldest !== undefined) results.delete(oldest);
  try {
    return (await result) as T;
  } catch (error) {
    if (results.get(key) === result) results.delete(key);
    throw error;
  }
}

/**
 * Runs `read` so that all of it is about one state of the database. Unlike `inSnapshot` it can use
 * what is remembered, which a search needs to be fast. When something changed meanwhile, it reads
 * again, and takes a snapshot in the end, because others can write without a pause.
 */
export async function readConsistently<T>(
  ctx: Context,
  read: (ctx: Context) => Promise<T>,
): Promise<T> {
  if (ctx.db.isTransaction) return read(ctx);
  for (let tries = 0; tries < MAX_TRIES; tries += 1) {
    const before = await readState(ctx);
    const result = await read(ctx);
    if ((await readState(ctx)) === before) return result;
  }
  return inSnapshot(ctx, read);
}

/** Differs after every change: the first number for those of others, the second for our own. */
async function readState(ctx: Context): Promise<string> {
  const { rows } = await sql<{ others: number; own: number }>`
    SELECT data_version AS others, total_changes() AS own FROM pragma_data_version
  `.execute(ctx.db);
  const [row] = rows;
  if (!row) throw new Error("SQLite did not say which version of the data it reads.");
  return `${row.others} ${row.own}`;
}
