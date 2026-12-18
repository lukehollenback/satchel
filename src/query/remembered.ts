import { sql } from "kysely";

import type { Context } from "../context.ts";

/** Enough for what a few people look at, while each result stays small. */
const MAX_REMEMBERED = 32;

interface Remembered {
  /** What the database was like just before the result was read. */
  readonly state: string;
  readonly result: Promise<unknown>;
}

/** The results of each connection, the one used last at the end. */
const rememberedBy = new WeakMap<Context["db"], Map<string, Remembered>>();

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
  const results = rememberedBy.get(ctx.db) ?? new Map<string, Remembered>();
  rememberedBy.set(ctx.db, results);

  const known = results.get(key);
  const current = known?.state === state ? known : { state, result: read() };
  results.delete(key);
  results.set(key, current);
  for (const oldest of results.keys()) {
    if (results.size <= MAX_REMEMBERED) break;
    results.delete(oldest);
  }
  try {
    return (await current.result) as T;
  } catch (error) {
    if (results.get(key) === current) results.delete(key);
    throw error;
  }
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
