import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

import { type Config, loadConfig } from "../../src/config.ts";
import type { Actor, Context } from "../../src/context.ts";
import { createContext, openDatabase } from "../../src/db/database.ts";

export interface TestLibrary {
  readonly ctx: Context;
  readonly config: Config;
  readonly close: () => Promise<void>;
}

export const TEST_PERSON: Actor = { source: "human", name: "tester" };

/** An in-memory database, a temp library root, and a way to dispose of both. */
export async function openTestLibrary(): Promise<TestLibrary> {
  const root = await mkdtemp(join(tmpdir(), "satchel-test-"));
  const config = loadConfig({
    LIBRARY_ROOT: join(root, "library"),
    DATA_DIR: join(root, "data"),
    LICENSE_FETCH: "false",
  });
  const db = await openDatabase(":memory:");
  return {
    ctx: createContext(db, TEST_PERSON),
    config,
    close: async () => {
      await db.destroy();
      await rm(root, { recursive: true, force: true });
    },
  };
}

export interface DatabaseFolder {
  readonly file: string;
  /** Opens the database, each time with a connection of its own. */
  readonly open: () => Promise<Context>;
}

/**
 * A folder for a database on the disk. One hook closes every connection and then removes the
 * folder, also after a failure. Hooks run in the order in which they were added, and Windows cannot
 * delete a file that is open.
 */
export async function openDatabaseFolder(t: TestContext): Promise<DatabaseFolder> {
  const folder = await mkdtemp(join(tmpdir(), "satchel-database-"));
  const file = join(folder, "satchel.sqlite");
  const opened: Context[] = [];
  t.after(async () => {
    for (const { db } of opened) await db.destroy();
    await rm(folder, { recursive: true, force: true });
  });
  return {
    file,
    open: async () => {
      const ctx = createContext(await openDatabase(file), TEST_PERSON);
      opened.push(ctx);
      return ctx;
    },
  };
}
