import assert from "node:assert/strict";
import { test } from "node:test";

import type { Context } from "../../src/context.ts";
import { createLicenseCopyHandler } from "../../src/licenses/copy-job.ts";
import {
  PageFailedError,
  type PageReader,
  PageRefusedError,
} from "../../src/licenses/read-page.ts";
import { InvalidInputError } from "../../src/query/errors.ts";
import {
  assignLicense,
  createLicense,
  getLicense,
  requestLicenseCopy,
  savePersonCopy,
} from "../../src/query/license-admin.ts";
import {
  enqueueLicenseCopies,
  LICENSE_COPY_JOB,
  listMissingCopies,
} from "../../src/query/license-copy-jobs.ts";
import { writeZip } from "../support/archives.ts";
import { deferred } from "../support/deferred.ts";
import {
  archiveRows,
  type ImportLibrary,
  leaveKilled,
  runJobs,
  scan,
  scanAndImport,
  withImportLibrary,
} from "../support/importing.ts";
import { attemptRows, copyRows, fakeReader, jobRows } from "../support/license-copies.ts";
import {
  addPack,
  confirmShown,
  editShown,
  licenseIdOf,
  PAGES_ALLOWED,
  propose,
} from "../support/licenses.ts";
import { withQueryHook, writtenTable } from "../support/query-hook.ts";
import { sidecarJson, writeSidecar } from "../support/sidecars.ts";

const PAGE = "https://example.com/license";
const LICENSE = { name: "Example License", url: PAGE };

async function addArchive(lib: ImportLibrary, name: string, license: object = LICENSE) {
  await writeZip(await lib.inDownloads(`${name}.zip`), { [`${name}.dat`]: name });
  await writeSidecar(lib, `${name}.zip`, sidecarJson({ name, license }));
}

/** A license with an address that one pack has, and the pack. */
async function addUsedLicense(ctx: Context, url: string | null = PAGE) {
  const licenseId = await createLicense(ctx, { name: "Example License", url });
  const packId = await addPack(ctx, "Forest");
  await propose(ctx, packId, licenseId);
  return { licenseId, packId };
}

test("AC-L10 200 packs under one license ask for its page once and make one copy", () =>
  withImportLibrary(async (lib) => {
    const { readPage, asked } = fakeReader();
    for (let pack = 0; pack < 200; pack += 1) await addArchive(lib, `Pack${pack}x`);
    await scanAndImport(lib, readPage);
    assert.ok((await archiveRows(lib.ctx)).every((row) => row.state === "imported"));
    assert.deepEqual(asked, [PAGE]);
    const [copy, ...others] = await copyRows(lib.ctx);
    assert.equal(others.length, 0);
    assert.match(copy?.text ?? "", /^Example License\n\nTerms\.\n\nYou may use it/);
    assert.deepEqual(
      [copy?.source, copy?.url, copy?.file_id, copy?.media_type],
      ["web_page", PAGE, null, "text/html"],
    );
    // The next start and the next pack find nothing to do.
    await enqueueLicenseCopies(lib.ctx);
    await addArchive(lib, "Late");
    await scanAndImport(lib, readPage);
    assert.equal(asked.length, 1);
  }));

test("AC-L12 when a page refuses or fails, the import succeeds and a person is asked", () =>
  withImportLibrary(async (lib) => {
    const reasons = new Map<string, string | Error>([
      [
        "https://example.com/a",
        new PageRefusedError("The site does not let Satchel read it (403)."),
      ],
      ["https://example.com/b", new PageFailedError("There is no site with this name.")],
      ["https://example.com/c", new TypeError("A fault inside a parser")],
    ]);
    const { readPage, asked } = fakeReader((url) => reasons.get(url) ?? "Terms.");
    for (const letter of ["a", "b", "c"]) {
      const license = { name: `License ${letter}`, url: `https://example.com/${letter}` };
      await addArchive(lib, `Pack ${letter}`, license);
    }
    const short: PageReader = async (url) => ({
      url,
      mediaType: "text/html",
      body: Buffer.from(`<p>Please sign in.</p><script>${"x".repeat(1000)}</script>`),
    });
    await scanAndImport(lib, readPage);
    await addArchive(lib, "Pack d", { name: "License d", url: "https://example.com/d" });
    await scanAndImport(lib, short);

    assert.ok((await archiveRows(lib.ctx)).every((row) => row.state === "imported"));
    assert.deepEqual(await copyRows(lib.ctx), []);
    assert.ok((await jobRows(lib.ctx, LICENSE_COPY_JOB)).every((job) => job.state === "done"));
    assert.deepEqual(
      (await attemptRows(lib.ctx)).map((row) => [row.url.at(-1), row.state]).sort(),
      [
        ["a", "refused"],
        ["b", "failed"],
        ["c", "failed"],
        ["d", "refused"],
      ],
    );
    assert.deepEqual(
      (await listMissingCopies(lib.ctx)).map(({ licenseId: _, ...missing }) => missing),
      [
        ["a", "The site does not let Satchel read it (403)."],
        ["b", "There is no site with this name."],
        ["c", "The page could not be read."],
        ["d", "The page holds almost no text."],
      ].map(([letter, reason]) => ({
        name: `License ${letter}`,
        url: `https://example.com/${letter}`,
        reason,
      })),
    );
    // Nobody asks such a site again, whatever else is imported.
    const { length: jobs } = await jobRows(lib.ctx, LICENSE_COPY_JOB);
    await addArchive(lib, "Another", { name: "License a", url: "https://example.com/a" });
    await enqueueLicenseCopies(lib.ctx);
    await scanAndImport(lib, readPage);
    assert.equal(asked.length, 3);
    assert.equal((await jobRows(lib.ctx, LICENSE_COPY_JOB)).length, jobs);
  }));

test("AC-L13 a later copy leaves the earlier ones, the terms and the confirmations", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    const { licenseId, packId } = await addUsedLicense(ctx);
    let text = "First.";
    const { readPage, asked } = fakeReader(() => text);
    await enqueueLicenseCopies(ctx);
    await runJobs(lib, readPage);
    await confirmShown(ctx, licenseId, [packId]);
    const before = await getLicense(ctx, licenseId);

    // The same page again is no new copy.
    await requestLicenseCopy(ctx, licenseId, PAGES_ALLOWED);
    await runJobs(lib, readPage);
    const { lastVisit, ...same } = await getLicense(ctx, licenseId);
    const { lastVisit: firstVisit, ...shown } = before;
    assert.deepEqual(same, shown);
    assert.deepEqual([firstVisit?.outcome, lastVisit?.outcome], ["saved", "unchanged"]);

    text = "Second.";
    await requestLicenseCopy(ctx, licenseId, PAGES_ALLOWED);
    await runJobs(lib, readPage);
    const after = await getLicense(ctx, licenseId);
    assert.equal(asked.length, 3);
    assert.equal(after.copies.length, 2);
    assert.deepEqual(after.copies[1], before.copies[0]);
    assert.match(after.copies[0]?.text ?? "", /Second/);
    assert.deepEqual([after.terms, after.packs], [before.terms, before.packs]);
    const pack = await ctx.db.selectFrom("packs").selectAll().executeTakeFirstOrThrow();
    assert.deepEqual(
      [pack.license_state, pack.confirmed_copy_id],
      ["confirmed", before.copies[0]?.id],
    );
  }));

test("a check that is refused keeps the copies and says why, until one works", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    const { licenseId } = await addUsedLicense(ctx);
    await savePersonCopy(ctx, { licenseId, text: "Pasted." });
    await requestLicenseCopy(ctx, licenseId, PAGES_ALLOWED);
    await runJobs(lib, fakeReader(() => new PageRefusedError("No.")).readPage);
    assert.equal((await copyRows(ctx)).length, 1);
    assert.deepEqual(
      (await attemptRows(ctx)).map((row) => row.reason),
      ["No."],
    );
    await requestLicenseCopy(ctx, licenseId, PAGES_ALLOWED);
    await runJobs(lib, fakeReader().readPage);
    assert.equal((await copyRows(ctx)).length, 2);
    assert.deepEqual(
      (await attemptRows(ctx)).map(({ state, reason }) => [state, reason]),
      [["saved", null]],
    );
  }));

test("only a license that has an address, a pack and no text is read on its own", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    const url = (name: string) => `https://example.com/${name}`;
    const add = (name: string, hasAddress = true) =>
      createLicense(ctx, { name, url: hasAddress ? url(name) : null });
    await add("unused");
    const withoutAddress = await add("without-address", false);
    const read = await add("read");
    const pasted = await add("pasted");
    const onAsset = await add("on-asset");
    const packId = await addPack(ctx, "Forest", ["Oak", "Elm", "Fir", "Ash"]);
    await propose(ctx, packId, withoutAddress);
    await propose(ctx, packId, pasted, ["Oak"]);
    await propose(ctx, packId, onAsset, ["Elm"]);
    await savePersonCopy(ctx, { licenseId: pasted, text: "Pasted." });
    const { readPage, asked } = fakeReader();
    // A person who gives a pack another license gets its text as well.
    await assignLicense(ctx, [await addPack(ctx, "Ocean")], read, PAGES_ALLOWED);
    assert.equal((await jobRows(ctx, LICENSE_COPY_JOB)).length, 1);
    await enqueueLicenseCopies(ctx);
    await runJobs(lib, readPage);
    assert.deepEqual([...asked].sort(), [url("on-asset"), url("read")]);
    assert.deepEqual(
      (await listMissingCopies(ctx)).map(({ name, reason }) => [name, reason]),
      [["without-address", null]],
    );
  }));

test("a text that arrives while the job waits makes the visit needless, unless a person asked", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    const { licenseId } = await addUsedLicense(ctx);
    const { readPage, asked } = fakeReader();
    await enqueueLicenseCopies(ctx);
    await savePersonCopy(ctx, { licenseId, text: "Pasted." });
    await runJobs(lib, readPage);
    assert.deepEqual(asked, []);

    // The request of a person takes over a job that waits already.
    await ctx.db.deleteFrom("license_copies").execute();
    await enqueueLicenseCopies(ctx);
    await savePersonCopy(ctx, { licenseId, text: "Pasted." });
    await requestLicenseCopy(ctx, licenseId, PAGES_ALLOWED);
    assert.equal(
      (await jobRows(ctx, LICENSE_COPY_JOB)).filter((job) => job.state === "queued").length,
      1,
    );
    await runJobs(lib, readPage);
    assert.deepEqual(asked, [PAGE]);
  }));

test("the local copy of a license is read in its place, and a refusal holds for it too", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    const mit = await licenseIdOf(ctx, "mit");
    const packId = await addPack(ctx, "Forest");
    const edit = (note: string) => editShown(ctx, mit, { ai_training: { value: "no", note } });
    await assignLicense(ctx, [packId], mit, PAGES_ALLOWED);
    // The visit of the curated license waits, and then no pack has that one any more.
    const first = await edit("First.");
    const refused = fakeReader(() => new PageRefusedError("No."));
    await runJobs(lib, refused.readPage);
    assert.equal(refused.asked.length, 1);
    assert.deepEqual(
      (await attemptRows(ctx)).map((row) => row.license_id),
      [first],
    );

    await assignLicense(ctx, [packId], mit, PAGES_ALLOWED);
    await runJobs(lib, refused.readPage);
    assert.equal(refused.asked.length, 2);
    const second = await edit("Second.");
    await enqueueLicenseCopies(ctx);
    await runJobs(lib, refused.readPage);
    assert.equal(refused.asked.length, 2, "the site refused this address already");
    const missing = (await listMissingCopies(ctx)).find((row) => row.licenseId === second);
    assert.equal(missing?.reason, "No.");
  }));

test("a text that a person adds while the page is read stays the newest", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    const { licenseId } = await addUsedLicense(ctx);
    const { readPage } = fakeReader();
    await enqueueLicenseCopies(ctx);
    await runJobs(lib, async (url, signal) => {
      await savePersonCopy(ctx, { licenseId, text: "Pasted." });
      return readPage(url, signal);
    });
    assert.deepEqual(
      (await copyRows(ctx)).map((row) => row.text),
      ["Pasted."],
    );
  }));

test("AC-L27 only a person can ask for a page again, and only when there is one to read", () =>
  withImportLibrary(async ({ ctx }) => {
    const { licenseId } = await addUsedLicense(ctx);
    for (const source of ["agent", "importer"] as const) {
      const other = { ...ctx, actor: { source, name: "other" } };
      await assert.rejects(requestLicenseCopy(other, licenseId, PAGES_ALLOWED), /Only a human/);
    }
    await assert.rejects(requestLicenseCopy(ctx, "nothing", PAGES_ALLOWED), /does not exist/);
    const none = await createLicense(ctx, { name: "No Address" });
    await assert.rejects(requestLicenseCopy(ctx, none, PAGES_ALLOWED), /has no web address/);
    await assert.rejects(
      requestLicenseCopy(ctx, await licenseIdOf(ctx, "mit"), PAGES_ALLOWED),
      /No pack has/,
    );
    assert.deepEqual(await jobRows(ctx, LICENSE_COPY_JOB), []);
  }));

test("AC-L28 without a reader nothing is read or stored, and it is made up for later", () =>
  withImportLibrary(async (lib) => {
    await addArchive(lib, "Forest");
    await scanAndImport(lib, null);
    assert.deepEqual([await copyRows(lib.ctx), await attemptRows(lib.ctx)], [[], []]);
    assert.deepEqual(
      (await listMissingCopies(lib.ctx)).map(({ name, reason }) => [name, reason]),
      [["Example License", null]],
    );
    await enqueueLicenseCopies(lib.ctx);
    await runJobs(lib, fakeReader().readPage);
    assert.equal((await copyRows(lib.ctx)).length, 1);
  }));

test("AC-L25 a new archive is imported while 30 license pages are slow", () =>
  withImportLibrary(
    async (lib) => {
      const gate = deferred();
      const reading = deferred();
      let waiting = 0;
      const slow: PageReader = async () => {
        waiting += 1;
        if (waiting === 4) reading.resolve();
        await gate.promise;
        throw new PageFailedError("The page took longer than 15 seconds.");
      };
      for (let pack = 0; pack < 30; pack += 1) {
        const license = { name: `License ${pack}x`, url: `https://example.com/${pack}` };
        await addArchive(lib, `Pack${pack}x`, license);
      }
      const work = scanAndImport(lib, slow);
      await reading.promise;
      // The runner of this test starts again only when it is told, as after a scan of `watch`.
      const isImported = async (): Promise<boolean> =>
        (await archiveRows(lib.ctx)).every((row) => row.state === "imported");
      while (!(await isImported())) await new Promise((resolve) => setImmediate(resolve));
      assert.equal(waiting, 4, "all archives are imported while the first pages are read");
      gate.resolve();
      await work;
      assert.equal(waiting, 30);
      assert.equal((await attemptRows(lib.ctx)).length, 30);
    },
    { jobConcurrency: 2 },
  ));

test("a killed save leaves no half copy, and the next start makes one", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    const { licenseId } = await addUsedLicense(ctx);
    const { readPage } = fakeReader();
    const tables = ["license_copies", "events"];
    for (const table of tables) {
      const broken = withQueryHook(ctx, {
        before: (node) => {
          if (writtenTable(node) === table) throw new Error(`Killed at ${table}.`);
        },
      });
      const run = createLicenseCopyHandler(broken, readPage);
      await assert.rejects(run({ licenseId }, { attempts: 1 }), /Killed/);
      assert.deepEqual([await copyRows(ctx), await attemptRows(ctx)], [[], []], table);
    }
    await enqueueLicenseCopies(ctx);
    await leaveKilled(lib, LICENSE_COPY_JOB, 1);
    await runJobs(lib, readPage);
    assert.equal((await copyRows(ctx)).length, 1);
    // A kill between the copy and the end of its job does not ask the site again.
    const { readPage: again, asked } = fakeReader(() => "Another text.");
    await createLicenseCopyHandler(ctx, again)({ licenseId }, { attempts: 2 });
    assert.deepEqual([asked.length, (await copyRows(ctx)).length], [0, 1]);
  }));

test("a page that ended Satchel three times is not read again, and a person is asked", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    const { licenseId } = await addUsedLicense(ctx);
    const { readPage, asked } = fakeReader();
    await enqueueLicenseCopies(ctx);
    await leaveKilled(lib, LICENSE_COPY_JOB, 3);
    await runJobs(lib, readPage);
    assert.equal(asked.length, 0);
    assert.match((await listMissingCopies(ctx))[0]?.reason ?? "", /interrupted 3 times/);
    await requestLicenseCopy(ctx, licenseId, PAGES_ALLOWED);
    await runJobs(lib, readPage);
    assert.equal(asked.length, 1);
  }));

test("a stop breaks off a page, and the next start reads it", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    const { licenseId } = await addUsedLicense(ctx);
    const stop = new AbortController();
    const reason = new Error("Stopping.");
    const waits: PageReader = (_url, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason));
        stop.abort(reason);
      });
    const run = createLicenseCopyHandler(ctx, waits);
    await assert.rejects(run({ licenseId }, { attempts: 1, signal: stop.signal }), reason);
    assert.deepEqual(await attemptRows(ctx), []);
  }));

test("a scan alone reads nothing", () =>
  withImportLibrary(async (lib) => {
    await addArchive(lib, "Forest");
    await scan(lib);
    assert.deepEqual(await jobRows(lib.ctx, LICENSE_COPY_JOB), []);
  }));

test("AC-L27 a request that comes while the page is read leads to one more visit after it", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    const { licenseId } = await addUsedLicense(ctx);
    let visits = 0;
    let running = 0;
    const { readPage } = fakeReader(() => `Version ${visits}.`);
    await enqueueLicenseCopies(ctx);
    await runJobs(lib, async (url, signal) => {
      visits += 1;
      running += 1;
      assert.equal(running, 1, "the second visit waits for the first");
      const page = await readPage(url, signal);
      // Two requests for the same thing are one.
      if (visits === 1) await requestLicenseCopy(ctx, licenseId, PAGES_ALLOWED);
      if (visits === 1) await requestLicenseCopy(ctx, licenseId, PAGES_ALLOWED);
      running -= 1;
      return page;
    });
    assert.equal(visits, 2);
    const texts = (await copyRows(ctx)).map((row) => /Version \d/.exec(row.text ?? "")?.[0]);
    assert.deepEqual(texts, ["Version 1", "Version 2"]);
  }));

test("AC-L13 a page that goes back to an older text gives a new copy", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    const { licenseId } = await addUsedLicense(ctx);
    for (const text of ["First.", "Second.", "First.", "First."]) {
      await requestLicenseCopy(ctx, licenseId, PAGES_ALLOWED);
      await runJobs(lib, fakeReader(() => text).readPage);
    }
    const { copies } = await getLicense(ctx, licenseId);
    assert.deepEqual(
      copies.map((copy) => /First|Second/.exec(copy.text ?? "")?.[0]),
      ["First", "Second", "First"],
    );
  }));

test("AC-L29 a page that failed is tried again a day later, and one that refused is not", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    const packId = await addPack(ctx, "Forest", ["Oak", "Elm"]);
    for (const [asset, name] of [
      ["Oak", "failed"],
      ["Elm", "refused"],
    ] as const) {
      const url = `https://example.com/${name}`;
      await propose(ctx, packId, await createLicense(ctx, { name, url }), [asset]);
    }
    const { readPage, asked } = fakeReader((url) =>
      url.endsWith("failed") ? new PageFailedError("Down.") : new PageRefusedError("No."),
    );
    const startAfter = async (hours: number): Promise<number> => {
      const now = () => new Date(Date.now() + hours * 3_600_000);
      const later = { ...lib, ctx: { ...ctx, now } };
      const before = asked.length;
      await enqueueLicenseCopies(later.ctx);
      await runJobs(later, readPage);
      return asked.length - before;
    };
    assert.equal(await startAfter(0), 2);
    assert.equal(await startAfter(23), 0);
    assert.equal(await startAfter(25), 1);
    assert.equal(asked.at(-1), "https://example.com/failed");
    assert.equal(await startAfter(26), 0, "the day starts again with each try");
    assert.equal(await startAfter(1000), 1);
    // Only a start does this, and no pack that comes in between.
    const later = { ...ctx, now: () => new Date(Date.now() + 5000 * 3_600_000) };
    const { length } = await jobRows(ctx, LICENSE_COPY_JOB);
    await enqueueLicenseCopies(later, { packId });
    assert.equal((await jobRows(ctx, LICENSE_COPY_JOB)).length, length);
  }));

test("AC-L28 a request is refused in plain words when no page may be read", () =>
  withImportLibrary(async ({ ctx, config }) => {
    const { licenseId } = await addUsedLicense(ctx);
    assert.equal(config.licenseFetch, false);
    await assert.rejects(requestLicenseCopy(ctx, licenseId, config), (error) => {
      assert.ok(error instanceof InvalidInputError);
      assert.match(error.message, /LICENSE_FETCH=false/);
      return true;
    });
    assert.deepEqual(await jobRows(ctx, LICENSE_COPY_JOB), []);
  }));

test("a stored reason is short and one line, and a stored address is one that may be stored", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    const { licenseId } = await addUsedLicense(ctx);
    const reason = `Line one.\r\nLine\u001b[31m two. ${"\u{1F332}".repeat(300)}`;
    await enqueueLicenseCopies(ctx);
    await runJobs(lib, fakeReader(() => new PageRefusedError(reason)).readPage);
    const [attempt] = await attemptRows(ctx);
    const stored = attempt?.reason ?? assert.fail("There is no reason.");
    assert.match(stored, /^Line one\. Line\[31m two\. /);
    assert.ok(stored.length <= 200);
    assert.ok(stored.isWellFormed());

    for (const [url, stored] of [
      ["https://example.com/moved", "https://example.com/moved"],
      [`https://example.com/${"a".repeat(2048)}`, PAGE],
    ] as const) {
      const { readPage } = fakeReader(() => `Found at ${stored}.`);
      await requestLicenseCopy(ctx, licenseId, PAGES_ALLOWED);
      await runJobs(lib, async (asked, signal) => ({ ...(await readPage(asked, signal)), url }));
      assert.equal((await getLicense(ctx, licenseId)).copies[0]?.url, stored);
    }
  }));

test("a page of characters that nobody can see holds almost no text", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    await addUsedLicense(ctx);
    await enqueueLicenseCopies(ctx);
    const body = Buffer.from(`<p>Sign in.${"\u200B\u2060\u3164".repeat(200)}</p>`);
    await runJobs(lib, async (url) => ({ url, mediaType: "text/html; charset=utf-8", body }));
    assert.deepEqual(await copyRows(ctx), []);
    assert.equal((await attemptRows(ctx))[0]?.reason, "The page holds almost no text.");
  }));
