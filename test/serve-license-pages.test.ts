import assert from "node:assert/strict";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";

import { licenseDetailsSchema, licensesSchema, shelvesSchema } from "../src/api/contract.ts";
import { runCli } from "../src/cli.ts";
import { createContext, openDatabase } from "../src/db/database.ts";
import type { PageReader } from "../src/licenses/read-page.ts";
import { LICENSE_COPY_JOB } from "../src/query/license-copy-jobs.ts";
import { writeZip } from "./support/archives.ts";
import { deferred } from "./support/deferred.ts";
import { TEST_PERSON } from "./support/library.ts";
import { attemptRows, copyRows, fakeReader, jobRows } from "./support/license-copies.ts";
import { addPack, insertCopy, licenseIdOf, propose } from "./support/licenses.ts";
import { writeTestPages } from "./support/pages.ts";
import { Output } from "./support/watching.ts";

const JSON_TYPE = { "content-type": "application/json", "sec-fetch-site": "same-origin" };

/** A library in which a pack has the MIT License with a text, so no page is read on its own. */
async function openLibrary(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "satchel-serve-pages-"));
  let running: Promise<number> | null = null;
  const stop = async (): Promise<number | null> => {
    process.emit("SIGINT");
    return running;
  };
  t.after(async () => {
    await stop();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const env = {
    LIBRARY_ROOT: join(root, "library"),
    DATA_DIR: join(root, "data"),
    BIND: "127.0.0.1:0",
    LICENSE_FETCH: "true",
  };
  await mkdir(join(root, "library", "downloads"), { recursive: true });
  await mkdir(join(root, "data"));
  const pagesDir = await writeTestPages(join(root, "pages"));
  const withDatabase = async <T>(use: (ctx: ReturnType<typeof createContext>) => Promise<T>) => {
    const db = await openDatabase(join(root, "data", "satchel.sqlite"));
    try {
      return await use(createContext(db, TEST_PERSON));
    } finally {
      await db.destroy();
    }
  };
  await withDatabase(async (ctx) => {
    const mit = await licenseIdOf(ctx, "mit");
    await propose(ctx, await addPack(ctx, "Castle"), mit);
    await insertCopy(ctx, mit, { text: "Old terms.", takenAt: "2026-01-01T00:00:00.000Z" });
  });
  const serve = async (readPage: PageReader) => {
    const output = new Output();
    const write = (text: string) => output.line(text.trimEnd());
    running = runCli(["serve"], env, write, { readPage, pagesDir });
    // A start that failed is told at once, instead of by the limit of the test.
    const ended = running.then((code) => assert.fail(`${code}: ${output.lines.join("\n")}`));
    await Promise.race([output.waitFor(/^Satchel is at /), ended]);
    const [line = ""] = output.matching(/^Satchel is at /);
    return { output, api: `${line.replace("Satchel is at ", "")}/api/v1` };
  };
  return { root, serve, stop, withDatabase };
}

test("AC-L25 AC-L27 AC-A22 serve goes on while a page is slow, and a stop leaves the visit", {
  timeout: 30_000,
}, async (t) => {
  const { root, serve, stop, withDatabase } = await openLibrary(t);
  const reading = deferred();
  const { output, api } = await serve(
    (_url, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason));
        reading.resolve();
      }),
  );
  const get = async (path: string) => (await fetch(`${api}${path}`)).json();
  const { items } = licensesSchema.parse(await get("/licenses"));
  const { id } = items.find(({ slug }) => slug === "mit") ?? assert.fail("There is no license.");
  const check = { method: "POST", headers: JSON_TYPE, body: "{}" };
  assert.equal((await fetch(`${api}/licenses/${id}/check`, check)).status, 202);
  await reading.promise;

  await writeZip(join(root, "forest.zip"), { "a.dat": "a" });
  await rename(join(root, "forest.zip"), join(root, "library", "downloads", "forest.zip"));
  await output.waitFor(/^Imported → forest\.zip/);
  const shelves = shelvesSchema.parse(await get("/shelves"));
  assert.deepEqual(
    shelves.items.map(({ name }) => name),
    ["Castle", "Forest"],
  );
  const license = licenseDetailsSchema.parse(await get(`/licenses/${id}`));
  assert.deepEqual([license.isVisitPending, license.lastVisit], [true, null]);

  assert.equal(await stop(), 0);
  assert.deepEqual(output.matching(/^License text/), []);
  await withDatabase(async (ctx) => {
    const jobs = await jobRows(ctx, LICENSE_COPY_JOB);
    assert.deepEqual(
      jobs.map(({ state, attempts }) => [state, attempts]),
      [["queued", 0]],
    );
    assert.deepEqual(await attemptRows(ctx), []);
  });

  // The next start does what the person asked for.
  const next = await serve(fakeReader(() => "New terms.").readPage);
  await next.output.waitFor(/^License text saved → MIT License/);
  assert.equal(await stop(), 0);
  await withDatabase(async (ctx) => {
    assert.deepEqual(
      (await copyRows(ctx)).map(({ source }) => source),
      ["person", "web_page"],
    );
  });
});
