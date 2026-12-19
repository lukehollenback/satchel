import assert from "node:assert/strict";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

import { readBuiltPages } from "../../src/api/pages.ts";
import { type Config, loadConfig } from "../../src/config.ts";
import type { Context } from "../../src/context.ts";
import { createContext, openDatabase, openDatabaseForReading } from "../../src/db/database.ts";
import type { PageReader } from "../../src/licenses/read-page.ts";
import { type ServeOptions, serveCommand } from "../../src/serve-command.ts";
import { writeZip, type ZipEntries } from "./archives.ts";
import { TEST_PERSON } from "./library.ts";
import { writeTestPages } from "./pages.ts";
import { FakeSignals, Output } from "./watching.ts";

const FAST: ServeOptions = { settleMs: 0, debounceMs: 250, rescanMs: 60_000, retryMs: 10 };

const SERVING = /^Satchel is at /;

export interface Folders {
  readonly root: string;
  readonly env: Record<string, string>;
  readonly database: string;
  readonly pagesDir: string;
}

/** A library folder for one test. `release` runs before it is removed. */
export async function openFolders(t: TestContext, release: () => Promise<void>): Promise<Folders> {
  const root = await mkdtemp(join(tmpdir(), "satchel-serve-"));
  t.after(async () => {
    await release();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const env = {
    LIBRARY_ROOT: join(root, "library"),
    DATA_DIR: join(root, "data"),
    BIND: "127.0.0.1:0",
  };
  await mkdir(join(root, "library", "downloads"), { recursive: true });
  await mkdir(join(root, "data"));
  const pagesDir = await writeTestPages(join(root, "pages"));
  return { root, env, database: join(root, "data", "satchel.sqlite"), pagesDir };
}

export interface Serving {
  readonly root: string;
  readonly ctx: Context;
  readonly output: Output;
  readonly signals: FakeSignals;
  /** Of the first run, when it is started again. */
  readonly done: Promise<number>;
  /** Stops it and starts it again with the same library, at the same address. */
  readonly restart: (whileDown?: () => Promise<void>) => Promise<void>;
}

export interface ServingOptions extends Partial<ServeOptions> {
  /** Where the built pages are. Without it, the browser would get an empty page. */
  readonly pagesDir?: string;
  /** Stands for the web when the pages of licenses are read. Without it, none is read. */
  readonly readPage?: PageReader;
}

/** Starts the command on a new library. It ends in `t.after()`, also when the test times out. */
export async function startServing(
  t: TestContext,
  env: Record<string, string> = {},
  { pagesDir, readPage, ...options }: ServingOptions = {},
): Promise<Serving> {
  const closing: (() => Promise<unknown>)[] = [];
  const folders = await openFolders(t, async () => {
    for (const close of closing.toReversed()) await close();
  });
  const config = loadConfig({ ...folders.env, ...env });
  const pages = await readBuiltPages(pagesDir ?? folders.pagesDir);
  const db = await openDatabase(folders.database);
  closing.push(() => db.destroy());
  const readingDb = await openDatabaseForReading(folders.database);
  assert.ok(readingDb);
  closing.push(() => readingDb.destroy());
  const [ctx, reading] = [createContext(db, TEST_PERSON), createContext(readingDb, TEST_PERSON)];
  const [output, signals] = [new Output(), new FakeSignals()];
  const serve = (bind: Config["bind"]): Promise<number> =>
    serveCommand(
      {
        ctx,
        reading,
        pages,
        config: { ...config, bind },
        line: output.line,
        readPage: readPage ?? null,
      },
      { ...FAST, ...options, signals },
    );
  const done = serve(config.bind);
  let running = done;
  closing.push(async () => {
    signals.send();
    await running;
  });
  const restart: Serving["restart"] = async (whileDown) => {
    const { port } = new URL(await addressOf(output));
    const starts = output.matching(SERVING).length;
    signals.send();
    await running;
    await whileDown?.();
    running = serve({ ...config.bind, port: Number(port) });
    await output.waitForCount(SERVING, starts + 1);
  };
  return { root: folders.root, ctx, output, signals, done, restart };
}

/** The address that the command printed. */
export async function addressOf(output: Output): Promise<string> {
  await output.waitFor(SERVING);
  return output.matching(SERVING)[0]?.replace("Satchel is at ", "") ?? "";
}

/** Puts an archive into `downloads/` as a whole, so that no scan finds half of it. */
export async function arrive(root: string, name: string, entries: ZipEntries): Promise<void> {
  const staging = join(root, name);
  await writeZip(staging, entries);
  await rename(staging, join(root, "library", "downloads", name));
}
