import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
