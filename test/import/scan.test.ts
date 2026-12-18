import assert from "node:assert/strict";
import { appendFile, copyFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { scanDownloads } from "../../src/import/scan.ts";
import { claimNextJob, failJob } from "../../src/query/jobs.ts";
import { allowReading, CAN_DENY_READING, denyReading } from "../support/access.ts";
import { writeZip } from "../support/archives.ts";
import {
  archiveRows,
  fileRows,
  type ImportLibrary,
  packRows,
  runJobs,
  scan,
  scanAndImport,
  withImportLibrary,
  writeTree,
} from "../support/importing.ts";

function jobs(ctx: Parameters<typeof archiveRows>[0]) {
  return ctx.db.selectFrom("jobs").selectAll().orderBy("id").execute();
}

test("AC-I1 an unknown archive gets a staged pack and one queued job", () =>
  withImportLibrary(async (lib) => {
    await writeZip(await lib.inDownloads("sub/forest-tiles_HD.zip"), { "a.txt": "a" });
    const result = await scan(lib);
    assert.deepEqual(result, {
      queued: 1,
      known: 0,
      moved: 0,
      unsettled: [],
      unreadable: [],
      unreadablePacks: [],
      looseFiles: [],
      waitingSidecars: [],
    });
    const [archive] = await archiveRows(lib.ctx);
    const [pack] = await packRows(lib.ctx);
    assert.equal(archive?.path, "sub/forest-tiles_HD.zip");
    assert.equal(archive?.state, "queued");
    assert.equal(archive?.pack_id, pack?.id);
    assert.equal(pack?.name, "Forest Tiles HD");
    assert.equal(pack?.slug, "forest-tiles-hd");
    assert.equal(pack?.status, "staged");
    assert.equal((await jobs(lib.ctx)).length, 1);

    assert.deepEqual(await scan(lib), { ...result, queued: 0, known: 1 });
    assert.equal((await jobs(lib.ctx)).length, 1);
  }));

test("AC-I1 the same archive renamed, moved or copied creates no second pack", () =>
  withImportLibrary(async (lib) => {
    const first = await lib.inDownloads("one.zip");
    await writeZip(first, { "a.txt": "a" });
    await scan(lib);

    const second = await lib.inDownloads("deep/two.zip");
    await rename(first, second);
    assert.equal((await scan(lib)).moved, 1);
    assert.equal((await archiveRows(lib.ctx))[0]?.path, "deep/two.zip");

    await copyFile(second, await lib.inDownloads("a-copy.zip"));
    const copied = await scan(lib);
    assert.deepEqual([copied.queued, copied.known, copied.moved], [0, 2, 0]);
    assert.equal((await archiveRows(lib.ctx))[0]?.path, "deep/two.zip", "the original stays");
    assert.equal((await packRows(lib.ctx)).length, 1);
    assert.equal((await archiveRows(lib.ctx)).length, 1);
  }));

/** Writes the same number of bytes at the same time, so only a scan that reads can notice. */
async function replaceUnnoticed(path: string, content: string): Promise<void> {
  const { size } = await stat(path);
  assert.equal(size, content.length);
  await writeFile(path, content);
  await utimes(path, WHOLE_SECOND, WHOLE_SECOND);
}

/** Restoring a finer time would round it. */
const WHOLE_SECOND = new Date("2026-01-02T03:04:05Z");
/** A scan that waits for something to settle would never end a test. */
const FOREVER_MS = 60 * 60 * 1000;

test("AC-I26 an unchanged copy is neither read nor waited for again", { timeout: 5000 }, (t) =>
  withImportLibrary(async (lib) => {
    const copy = await lib.inDownloads("copy.zip");
    await writeFile(await lib.inDownloads("a.zip"), "aaaa");
    await writeFile(copy, "aaaa");
    await utimes(copy, WHOLE_SECOND, WHOLE_SECOND);
    await scan(lib);
    await replaceUnnoticed(copy, "bbbb");
    // The signal ends the wait when the test times out.
    const options = { settleMs: FOREVER_MS, signal: t.signal };
    const result = await scanDownloads(lib.ctx, lib.config, options);
    assert.deepEqual([result.queued, result.known], [0, 2]);

    // A new time is a reason to read it, and then it is an archive of its own.
    await utimes(copy, new Date(), new Date());
    assert.equal((await scan(lib)).queued, 1);
    assert.deepEqual(
      (await archiveRows(lib.ctx)).map((row) => row.path),
      ["a.zip", "copy.zip"],
    );
    assert.deepEqual(await lib.ctx.db.selectFrom("archive_copies").selectAll().execute(), []);
  }),
);

test("AC-I26 a remembered copy is found as moved once its original is gone", () =>
  withImportLibrary(async (lib) => {
    const original = await lib.inDownloads("a.zip");
    await writeFile(original, "aaaa");
    await copyFile(original, await lib.inDownloads("copy.zip"));
    await scan(lib);
    await scan(lib);
    await rm(original);
    assert.equal((await scan(lib)).moved, 1);
    const rows = await archiveRows(lib.ctx);
    assert.deepEqual(
      rows.map((row) => row.path),
      ["copy.zip"],
    );
    const again = await scan(lib);
    assert.deepEqual([again.known, again.moved, again.queued], [1, 0, 0]);
    assert.deepEqual(await lib.ctx.db.selectFrom("archive_copies").selectAll().execute(), []);
  }));

test("AC-I26 a copy of content that its archive no longer has is an archive of its own", () =>
  withImportLibrary(async (lib) => {
    const original = await lib.inDownloads("a.zip");
    await writeFile(original, "not a zip");
    await copyFile(original, await lib.inDownloads("copy.zip"));
    await scanAndImport(lib);
    await writeZip(original, { "a.txt": "a" });
    await scan(lib);
    await scan(lib);
    assert.deepEqual(
      (await archiveRows(lib.ctx)).map((row) => row.path),
      ["a.zip", "copy.zip"],
    );
  }));

test("AC-I1 two identical new archives in one scan give one pack", () =>
  withImportLibrary(async (lib) => {
    await writeZip(await lib.inDownloads("a.zip"), { "a.txt": "a" });
    await copyFile(await lib.inDownloads("a.zip"), await lib.inDownloads("b.zip"));
    const result = await scan(lib);
    assert.deepEqual([result.queued, result.known], [1, 1]);
    assert.equal((await packRows(lib.ctx)).length, 1);
  }));

test("an archive with the same path, size and time is known without being read", () =>
  withImportLibrary(async (lib) => {
    const path = await lib.inDownloads("a.zip");
    // A whole second, because restoring a finer time would round it.
    const time = new Date("2026-01-02T03:04:05Z");
    await writeFile(path, "aaaa");
    await utimes(path, time, time);
    await scan(lib);
    // Only a scan that hashed the file could notice this change.
    await writeFile(path, "bbbb");
    await utimes(path, time, time);
    const result = await scan(lib);
    assert.deepEqual([result.queued, result.known], [0, 1]);
  }));

test("a touched archive is recognized by its hash and not read again", () =>
  withImportLibrary(async (lib) => {
    const path = await lib.inDownloads("a.zip");
    await writeZip(path, { "a.txt": "a" });
    await scanAndImport(lib);
    const later = new Date(Date.now() + 60_000);
    await utimes(path, later, later);
    assert.equal((await scan(lib)).known, 1);
    const [archive] = await archiveRows(lib.ctx);
    assert.equal(archive?.mtime_ms, Math.trunc((await stat(path)).mtimeMs));
    assert.equal(archive?.state, "imported");
  }));

test("AC-I7 an archive still being copied is left for the next scan", () =>
  withImportLibrary(async (lib) => {
    const path = await lib.inDownloads("growing.zip");
    await writeFile(path, "start");
    await writeFile(await lib.inDownloads("done.zip"), "done");
    let scanning = true;
    // Grows for as long as the scan runs, so any two looks at the file differ.
    const copying = (async () => {
      while (scanning) {
        await appendFile(path, "more");
        await delay(10);
      }
    })();
    const result = await scan(lib, 300);
    scanning = false;
    await copying;
    assert.deepEqual(result.unsettled, ["growing.zip"]);
    assert.equal(result.queued, 1);

    const next = await scan(lib, 20);
    assert.deepEqual([next.queued, next.unsettled], [1, []]);
  }));

test("a folder pack is known by its total size, file count and newest time", () =>
  withImportLibrary(async (lib) => {
    const folder = await lib.inDownloads("bundle");
    await writeTree(folder, { "a.png": "a", "art/b.png": "b" });
    assert.equal((await scan(lib)).queued, 1);
    assert.equal((await scan(lib)).known, 1);
    const [archive] = await archiveRows(lib.ctx);
    assert.deepEqual([archive?.kind, archive?.size, archive?.file_count], ["folder", 2, 2]);

    await writeTree(folder, { ".DS_Store": "finder was here" });
    assert.equal((await scan(lib)).known, 1, "a system leftover is not a change");
  }));

for (const state of ["failed", "held"]) {
  test(`new content at the path of a ${state} archive replaces it and queues it again`, () =>
    withImportLibrary(async (lib) => {
      const path = await lib.inDownloads("a.zip");
      await writeFile(path, "broken");
      await scan(lib);
      const [before] = await archiveRows(lib.ctx);
      const job = await claimNextJob(lib.ctx);
      await failJob(lib.ctx, job?.id ?? "", "Done with it.");
      await lib.ctx.db
        .updateTable("archives")
        .set({ state, error: "Why.", possible_update_of: before?.pack_id ?? null })
        .execute();

      await writeZip(path, { "a.txt": "a" });
      assert.equal((await scan(lib)).queued, 1);
      const after = await archiveRows(lib.ctx);
      assert.equal(after.length, 1);
      assert.equal(after[0]?.id, before?.id);
      assert.equal(after[0]?.pack_id, before?.pack_id);
      assert.notEqual(after[0]?.sha256, before?.sha256);
      assert.equal(after[0]?.state, "queued");
      assert.equal(after[0]?.error, null);
      assert.equal(after[0]?.possible_update_of, null);
      assert.equal((await packRows(lib.ctx)).length, 1);
      await runJobs(lib);
      assert.equal((await archiveRows(lib.ctx))[0]?.state, "imported");
    }));
}

test("an archive that changes while its import is queued heals after two imports", () =>
  withImportLibrary(async (lib) => {
    const path = await lib.inDownloads("a.zip");
    await writeZip(path, { "a.txt": "a" });
    await scan(lib);
    await writeZip(path, { "a.txt": "a", "b.txt": "b" });

    assert.deepEqual((await scan(lib)).unsettled, ["a.zip"]);
    await runJobs(lib);
    const [failed] = await archiveRows(lib.ctx);
    assert.equal(failed?.state, "failed");
    assert.match(failed?.error ?? "", /changed after it was scanned/);

    await scanAndImport(lib);
    assert.deepEqual(
      (await archiveRows(lib.ctx)).map((row) => row.state),
      ["imported"],
    );
    assert.equal((await fileRows(lib.ctx)).length, 2);
  }));

test("a queued archive whose job was lost is queued again", () =>
  withImportLibrary(async (lib) => {
    await writeZip(await lib.inDownloads("a.zip"), { "a.txt": "a" });
    await scan(lib);
    await lib.ctx.db.deleteFrom("jobs").execute();
    assert.equal((await scanAndImport(lib)).known, 1);
    assert.equal((await archiveRows(lib.ctx))[0]?.state, "imported");
  }));

async function packNames(lib: ImportLibrary): Promise<readonly string[]> {
  return (await packRows(lib.ctx)).map((pack) => pack.name);
}

test("AC-I25 a loose file in a folder of imported archives changes nothing about them", () =>
  withImportLibrary(async (lib) => {
    await writeZip(await lib.inDownloads("bundle/a.zip"), { "a.dat": "a" });
    await scanAndImport(lib);
    await writeZip(await lib.inDownloads("bundle/b.zip"), { "b.dat": "bb" });
    await writeFile(await lib.inDownloads("bundle/readme.txt"), "Hello.");
    const result = await scanAndImport(lib);
    assert.deepEqual([result.queued, result.known], [1, 1]);
    assert.deepEqual(result.looseFiles, ["bundle/readme.txt"]);
    assert.deepEqual(await packNames(lib), ["A", "B"]);
    assert.deepEqual(
      (await fileRows(lib.ctx)).map((row) => row.rel_path),
      ["a.dat", "b.dat"],
    );
  }));

test("AC-I25 a folder pack that loses its loose files stays one pack", () =>
  withImportLibrary(async (lib) => {
    await writeZip(await lib.inDownloads("bundle/a.zip"), { "a.dat": "a" });
    await writeFile(await lib.inDownloads("bundle/hero.dat"), "hero");
    await scanAndImport(lib);
    await rm(await lib.inDownloads("bundle/hero.dat"));
    await scanAndImport(lib);
    const rows = await archiveRows(lib.ctx);
    assert.deepEqual(
      rows.map((row) => [row.path, row.kind, row.state]),
      [
        ["bundle", "folder", "imported"],
        ["bundle", "folder", "held"],
      ],
      "its new content may be an update of it, and its archive is no pack of its own",
    );
  }));

test("AC-D2 a rescan flags a deleted file as missing and clears the flag when it returns", () =>
  withImportLibrary(async (lib) => {
    await writeZip(await lib.inDownloads("pack.zip"), { "a.txt": "a", "sub/b.txt": "b" });
    await scanAndImport(lib);
    const missing = async () => (await fileRows(lib.ctx)).map((row) => row.missing);
    assert.deepEqual(await missing(), [0, 0]);

    await rm(lib.inLibrary("unsorted/pack/sub"), { recursive: true });
    await scan(lib);
    assert.deepEqual(await missing(), [0, 1]);

    await writeTree(lib.inLibrary("unsorted/pack"), { "sub/b.txt": "b" });
    await scan(lib);
    assert.deepEqual(await missing(), [0, 0]);

    await rm(lib.inLibrary("unsorted/pack"), { recursive: true });
    await scan(lib);
    assert.deepEqual(await missing(), [1, 1], "a whole pack can vanish too");
  }));

/** Imports one pack whose archive was touched or taken away between the scan and the import. */
async function failImport(
  lib: ImportLibrary,
  disturb: (path: string) => Promise<void>,
): Promise<string> {
  const path = await lib.inDownloads("a.zip");
  await writeZip(path, { "a.txt": "a" });
  await scan(lib);
  await disturb(path);
  await runJobs(lib);
  const [archive] = await archiveRows(lib.ctx);
  assert.equal(archive?.state, "failed");
  return path;
}

test("an archive that was only touched before its import is queued again by the next scan", () =>
  withImportLibrary(async (lib) => {
    await failImport(lib, (path) => utimes(path, new Date(1_000), new Date(1_000)));
    assert.equal((await archiveRows(lib.ctx))[0]?.failure, "source_changed");
    assert.equal((await scanAndImport(lib)).queued, 1);
    const [archive] = await archiveRows(lib.ctx);
    assert.deepEqual([archive?.state, archive?.error, archive?.failure], ["imported", null, null]);
  }));

for (const returnsTo of ["a.zip", "elsewhere/b.zip"]) {
  test(`an archive that was away during its import is queued again when it is at ${returnsTo}`, () =>
    withImportLibrary(async (lib) => {
      const aside = lib.inLibrary("aside.zip");
      await failImport(lib, (path) => rename(path, aside));
      assert.equal((await archiveRows(lib.ctx))[0]?.failure, "source_missing");
      assert.equal((await scanAndImport(lib)).queued, 0, "it is still away");
      await rename(aside, await lib.inDownloads(returnsTo));
      assert.equal((await scanAndImport(lib)).queued, 1);
      const [archive] = await archiveRows(lib.ctx);
      assert.deepEqual([archive?.state, archive?.path], ["imported", returnsTo]);
    }));
}

test("an archive that failed for any other reason waits for a retry or new content", () =>
  withImportLibrary(async (lib) => {
    const path = await lib.inDownloads("a.zip");
    await writeFile(path, "not a zip");
    await scanAndImport(lib);
    await utimes(path, new Date(1_000), new Date(1_000));
    const result = await scan(lib);
    assert.deepEqual([result.queued, result.known], [0, 1]);
    assert.equal((await archiveRows(lib.ctx))[0]?.state, "failed");
  }));

test("a file renamed in a folder pack before its import is noticed, and the next scan heals it", () =>
  withImportLibrary(async (lib) => {
    const folder = await lib.inDownloads("bundle");
    await writeTree(folder, { "old.dat": "a", "b.dat": "b" });
    await scan(lib);
    // Size, count and times all stay the same. Only the hash can tell.
    await rename(`${folder}/old.dat`, `${folder}/new.dat`);
    await runJobs(lib);
    const [failed] = await archiveRows(lib.ctx);
    assert.deepEqual([failed?.state, failed?.failure], ["failed", "source_changed"]);

    assert.equal((await scanAndImport(lib)).queued, 1);
    const rows = await archiveRows(lib.ctx);
    assert.deepEqual(
      rows.map((row) => row.state),
      ["imported"],
    );
    assert.deepEqual(
      (await fileRows(lib.ctx)).map((row) => row.rel_path),
      ["b.dat", "new.dat"],
    );
  }));

test("archives and packs that cannot be read are reported, and everything else goes on", () =>
  withImportLibrary(async (lib) => {
    await writeZip(await lib.inDownloads("first.zip"), { "a.dat": "a", "sub/b.dat": "b" });
    await writeZip(await lib.inDownloads("second.zip"), { "c.dat": "c" });
    await scanAndImport(lib);
    await rm(lib.inLibrary("unsorted/first/a.dat"));
    await rm(lib.inLibrary("unsorted/second/c.dat"));
    await writeZip(await lib.inDownloads("new.zip"), { "d.dat": "d" });
    await writeZip(await lib.inDownloads("secret.zip"), { "e.dat": "e" });
    await writeTree(await lib.inDownloads("art"), { "f.dat": "f", "deep/g.dat": "g" });
    await writeTree(await lib.inDownloads("lost+found"), { "h.dat": "h" });
    const locked = [
      lib.inLibrary("unsorted/first/sub"),
      await lib.inDownloads("secret.zip"),
      await lib.inDownloads("art/deep"),
      await lib.inDownloads("lost+found"),
    ];
    if (!CAN_DENY_READING) return;
    for (const path of locked) denyReading(path);
    try {
      const result = await scanAndImport(lib);
      assert.deepEqual(result.unreadable, ["art", "lost+found", "secret.zip"]);
      assert.deepEqual(result.unreadablePacks, ["unsorted/first"]);
      assert.deepEqual([result.queued, result.unsettled], [1, []]);
      const states = (await archiveRows(lib.ctx)).map((row) => `${row.path} ${row.state}`);
      assert.ok(states.includes("new.zip imported"), states.join());
      const flags = Object.fromEntries(
        (await fileRows(lib.ctx)).map((row) => [row.rel_path, row.missing]),
      );
      assert.equal(flags["a.dat"], 0, "a pack that cannot be read keeps its flags");
      assert.equal(flags["c.dat"], 1, "a readable pack is still checked");
    } finally {
      for (const path of locked) allowReading(path);
    }
  }));

test("AC-D2 a library that is not there fails the scan and flags nothing", () =>
  withImportLibrary(async (lib) => {
    await writeZip(await lib.inDownloads("pack.zip"), { "a.txt": "a" });
    await scanAndImport(lib);
    const unmounted = `${lib.config.libraryRoot}-unmounted`;
    await rename(lib.config.libraryRoot, unmounted);
    await assert.rejects(scan(lib), /LIBRARY_ROOT.*does not exist/);
    await rename(unmounted, lib.config.libraryRoot);
    assert.deepEqual(
      (await fileRows(lib.ctx)).map((row) => row.missing),
      [0],
    );
  }));

test("AC-A11 a scan that is aborted before it starts or while it waits records nothing", () =>
  withImportLibrary(async (lib) => {
    await writeZip(await lib.inDownloads("a.zip"), { "a.txt": "a" });
    const before = new AbortController();
    before.abort();
    await assert.rejects(
      scanDownloads(lib.ctx, lib.config, { settleMs: 0, signal: before.signal }),
      { name: "AbortError" },
    );
    assert.deepEqual(await archiveRows(lib.ctx), []);

    // A new archive waits for the settle time, and an abort during that ends the wait at once.
    const during = new AbortController();
    const waiting = scanDownloads(lib.ctx, lib.config, {
      settleMs: 60 * 60 * 1000,
      signal: during.signal,
    });
    during.abort();
    await assert.rejects(waiting, { name: "AbortError" });
    assert.deepEqual(await archiveRows(lib.ctx), []);
    assert.equal((await scan(lib)).queued, 1, "the next scan finds it as if nothing had happened");
  }));

test("AC-A11 a scan that is aborted between archives keeps the archives it recorded whole", () =>
  withImportLibrary(async (lib) => {
    for (const name of ["a", "b", "c"]) {
      await writeZip(await lib.inDownloads(`${name}.zip`), { [`${name}.txt`]: name });
    }
    const controller = new AbortController();
    let queued = 0;
    await assert.rejects(
      scanDownloads(lib.ctx, lib.config, {
        settleMs: 0,
        signal: controller.signal,
        // The first call is for the archives that were known. The second is for the first archive.
        onQueued: () => {
          queued += 1;
          if (queued === 2) controller.abort();
        },
      }),
      { name: "AbortError" },
    );
    const rows = await archiveRows(lib.ctx);
    assert.equal(rows.length, 1, "the archives after the stop were not recorded");
    assert.equal(rows[0]?.state, "queued");
    assert.equal((await jobs(lib.ctx)).length, 1);
    assert.equal((await scan(lib)).queued, 2, "the rest are found by the next scan");
  }));

test("the runner is told as each archive is queued, before the next one is hashed", () =>
  withImportLibrary(async (lib) => {
    for (const name of ["a", "b"]) {
      await writeZip(await lib.inDownloads(`${name}.zip`), { [`${name}.txt`]: name });
    }
    const jobCounts: number[] = [];
    await scanDownloads(lib.ctx, lib.config, {
      settleMs: 0,
      onQueued: () => void jobCounts.push(jobCounts.length),
    });
    // Once after the archives that were known, and once for each archive that was recorded.
    assert.equal(jobCounts.length, 3);
  }));

test("a scan that is told not to check for missing files leaves the flags alone", () =>
  withImportLibrary(async (lib) => {
    await writeZip(await lib.inDownloads("pack.zip"), { "a.txt": "a", "sub/b.txt": "b" });
    await scanAndImport(lib);
    await rm(lib.inLibrary("unsorted/pack/sub"), { recursive: true });
    const flags = async () => (await fileRows(lib.ctx)).map((row) => row.missing);
    await scanDownloads(lib.ctx, lib.config, { settleMs: 0, checkMissing: false });
    assert.deepEqual(await flags(), [0, 0]);
    await scan(lib);
    assert.deepEqual(await flags(), [0, 1]);
  }));
