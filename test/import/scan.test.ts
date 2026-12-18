import assert from "node:assert/strict";
import { appendFile, copyFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { claimNextJob, failJob } from "../../src/query/jobs.ts";
import { writeZip } from "../support/archives.ts";
import {
  archiveRows,
  fileRows,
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
    assert.deepEqual(result, { queued: 1, known: 0, moved: 0, unsettled: [], looseFiles: [] });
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
