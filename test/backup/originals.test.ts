import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { test } from "node:test";

import { listInbox } from "../../src/query/inbox.ts";
import { readExport, requestExport } from "../../src/query/sidecar-exports.ts";
import { parseSidecar } from "../../src/sidecar/schema.ts";
import { writeZip } from "../support/archives.ts";
import {
  exportAll,
  exportUntil,
  foretell,
  refuseLink,
  restoreShown,
  withSent,
} from "../support/backups.ts";
import { editPackShown } from "../support/edits.ts";
import { type FsHook, withFsHook } from "../support/fs-hook.ts";
import {
  type ImportLibrary,
  runJobs,
  scan,
  scanAndImport,
  withImportLibrary,
} from "../support/importing.ts";
import { sidecarJson, writeSidecar } from "../support/sidecars.ts";

const SIDECAR = "forest.zip.satchel.json";
const ORIGINAL = "forest.zip.satchel.original.json";
const SECOND = "forest.zip.satchel.original-2.json";
const OLD = JSON.stringify(sidecarJson({ name: "Forest", description: "By hand." }), null, 2);

const namesIn = async (lib: ImportLibrary): Promise<readonly string[]> =>
  (await readdir(lib.config.downloadsDir)).sort();

const read = async (lib: ImportLibrary, name: string): Promise<string> =>
  readFile(await lib.inDownloads(name), "utf8");

const withForest = (
  sidecar: string | undefined,
  run: (lib: ImportLibrary, id: string) => Promise<void>,
): Promise<void> =>
  withSent(
    { forest: { files: { "a.dat": "a", "b.dat": "b" }, ...(sidecar && { sidecar }) } },
    (lib, [id = ""]) => run(lib, id),
  );

/** A disk that has no hard links. */
const NO_LINKS: FsHook = {
  before: async (call) => {
    if (call === "link") await refuseLink();
  },
};

test("AC-S38 the sidecar that a person wrote stays beside the one of an export, once", () =>
  withForest(OLD, async (lib, id) => {
    const { ctx } = lib;
    const first = await exportAll(lib);
    assert.deepEqual([first.written, first.originals, first.leftOut], [1, 1, []]);
    assert.deepEqual(await namesIn(lib), ["forest.zip", SIDECAR, ORIGINAL].sort());
    assert.equal(await read(lib, ORIGINAL), OLD);
    assert.equal(parseSidecar(await read(lib, SIDECAR)).complete, true);

    // This one is Satchel's own, so nothing of a person goes away with it.
    await editPackShown(ctx, id, { vendor: "Vendor" });
    const second = await exportAll(lib);
    assert.deepEqual([second.written, second.originals], [1, 0]);
    await restoreShown(lib, await foretell(lib, id));
    await editPackShown(ctx, id, { vendor: "Other" });
    assert.deepEqual([(await exportAll(lib)).originals, (await namesIn(lib)).length], [0, 3]);

    // The same content again is there already, and another one gets a number.
    await writeSidecar(lib, "forest.zip", OLD);
    await scan(lib);
    await restoreShown(lib, await foretell(lib, id));
    assert.deepEqual([(await exportAll(lib)).originals, (await namesIn(lib)).length], [0, 3]);
    const other = JSON.stringify(sidecarJson({ name: "Forest", description: "Once more." }));
    await writeSidecar(lib, "forest.zip", other);
    await scan(lib);
    await restoreShown(lib, await foretell(lib, id));
    assert.equal((await exportAll(lib)).originals, 1);
    assert.deepEqual([await read(lib, ORIGINAL), await read(lib, SECOND)], [OLD, other]);
  }));

test("AC-S38 an original is nothing to a scan, and makes no folder a pack", () =>
  withForest(undefined, async (lib) => {
    const { ctx } = lib;
    await writeZip(await lib.inDownloads("sorted/cave.zip"), { "c.dat": "c" });
    await writeSidecar(lib, "sorted/cave.zip", sidecarJson({ name: "Cave" }));
    await scanAndImport(lib);
    assert.equal((await exportAll(lib)).originals, 1);
    await writeFile(await lib.inDownloads(SECOND), OLD);
    // A folder that no archive is recorded in is decided by what is in it.
    await writeZip(await lib.inDownloads("new/lake.zip"), { "l.dat": "l" });
    await writeFile(await lib.inDownloads("new/lake.zip.satchel.original.json"), OLD);
    const before = await ctx.db.selectFrom("packs").select("id").execute();
    const result = await scanAndImport(lib);
    assert.deepEqual([result.looseFiles, result.waitingSidecars], [[], []]);
    const paths = await ctx.db.selectFrom("archives").select("path").orderBy("path").execute();
    assert.deepEqual(
      paths.map((row) => row.path),
      ["forest.zip", "new/lake.zip", "sorted/cave.zip"],
    );
    assert.equal(
      (await ctx.db.selectFrom("packs").select("id").execute()).length,
      before.length + 1,
    );
  }));

test("AC-S38 AC-S32 a sidecar that says something in vain keeps no pack from its backup", () => {
  const entries = [{ files: ["gone.dat"], name: "My Work" }];
  const sidecar = JSON.stringify(sidecarJson({ name: "Forest" }, entries));
  return withForest(sidecar, async (lib) => {
    const isListed = async () => (await listInbox(lib.ctx)).some((item) => item.type === "sidecar");
    assert.equal(await isListed(), true);
    const done = await exportAll(lib);
    assert.deepEqual([done.written, done.originals, done.leftOut], [1, 1, []]);
    assert.equal(await read(lib, ORIGINAL), sidecar);
  });
});

test("AC-S17 AC-S38 a save right before the new sidecar gets its name is not lost", async (t) => {
  const saved = JSON.stringify(sidecarJson({ name: "Forest", description: "Saved just now." }));
  for (const isOwn of [false, true]) {
    await t.test(isOwn ? "over one of Satchel" : "over one of a person", () =>
      withForest(OLD, async (lib, id) => {
        if (isOwn) {
          await exportAll(lib);
          await editPackShown(lib.ctx, id, { vendor: "Vendor" });
        }
        let isSaved = false;
        const hook: FsHook = {
          before: async (call, path) => {
            if (call !== "rename" || isSaved || !path.includes("satchel-export-")) return;
            isSaved = true;
            await writeSidecar(lib, "forest.zip", saved);
          },
        };
        const done = await withFsHook(hook, () => exportAll(lib));
        assert.match(done.leftOut[0]?.reason ?? "", /was not applied/);
        assert.equal(await read(lib, SIDECAR), saved);
        const originals = (await namesIn(lib)).filter((name) => name !== "forest.zip");
        assert.deepEqual(originals, isOwn ? [SIDECAR, ORIGINAL] : [SIDECAR]);
        await scan(lib);
        const notices = (await listInbox(lib.ctx)).filter((item) => item.type === "sidecar");
        assert.equal(notices.length, 1, "It waits for the person.");
      }),
    );
  }
});

test("AC-S17 a save by a new file is noticed up to the last look", () =>
  withForest(OLD, async (lib) => {
    const saved = JSON.stringify(sidecarJson({ name: "Forest", description: "Saved anew." }));
    const hook: FsHook = {
      after: async (call, path) => {
        if (call !== "link" || !path.endsWith(SIDECAR)) return;
        await writeFile(await lib.inDownloads("saving.tmp"), saved);
        await rename(await lib.inDownloads("saving.tmp"), await lib.inDownloads(SIDECAR));
      },
    };
    const done = await withFsHook(hook, () => exportAll(lib));
    assert.match(done.leftOut[0]?.reason ?? "", /was not applied/);
    assert.equal(await read(lib, SIDECAR), saved);
    assert.deepEqual(await namesIn(lib), ["forest.zip", SIDECAR]);
  }));

test("AC-S38 a sidecar stays when no original can be beside it, because the name is too long", () =>
  withImportLibrary(async (lib) => {
    const archive = `${"n".repeat(236)}.zip`;
    await writeZip(await lib.inDownloads(archive), { "a.dat": "a" });
    await writeSidecar(lib, archive, OLD);
    await scanAndImport(lib);
    const done = await exportAll(lib);
    assert.deepEqual([done.written, done.leftOut.length], [0, 1]);
    assert.equal(await read(lib, `${archive}.satchel.json`), OLD);
    assert.deepEqual(await namesIn(lib), [archive, `${archive}.satchel.json`]);
  }));

test("AC-S38 an original is kept without hard links too", () =>
  withForest(OLD, async (lib) => {
    const done = await withFsHook(NO_LINKS, () => exportAll(lib));
    assert.deepEqual([done.written, done.originals], [1, 1]);
    assert.deepEqual(await namesIn(lib), ["forest.zip", SIDECAR, ORIGINAL].sort());
    assert.equal(await read(lib, ORIGINAL), OLD);
  }));

test("AC-S25 AC-S38 an export that is killed at any disk step loses neither sidecar", async (t) => {
  for (const hasLinks of [true, false]) {
    for (const isOwn of [false, true]) {
      const name = `${hasLinks ? "with" : "without"} hard links, over one of ${isOwn ? "Satchel" : "a person"}`;
      await t.test(name, { timeout: 120_000 }, async () => {
        let isKilled = true;
        for (let step = 1; isKilled; step += 1) {
          await withForest(OLD, async (lib, id) => {
            if (isOwn) {
              await exportAll(lib);
              await editPackShown(lib.ctx, id, { vendor: "Vendor" });
            }
            const old = await read(lib, SIDECAR);
            await requestExport(lib.ctx);
            let calls = 0;
            const fails = (): boolean => ++calls === step;
            isKilled = await exportUntil(lib, fails, { hasLinks });
            const killed = await read(lib, SIDECAR);
            assert.ok(killed === old || parseSidecar(killed).complete, `Step ${step}`);
            // The scan of the next start comes before the export goes on.
            await scan(lib);
            await withFsHook(hasLinks ? {} : NO_LINKS, () => runJobs(lib));
            assert.deepEqual((await readExport(lib.ctx))?.leftOut, []);
            const names = ["forest.zip", SIDECAR, ORIGINAL].sort();
            assert.deepEqual(await namesIn(lib), names, `Step ${step}`);
            assert.equal(await read(lib, ORIGINAL), OLD);
            assert.equal(parseSidecar(await read(lib, SIDECAR)).complete, true);
          });
        }
      });
    }
  }
});

test("AC-S25 AC-S38 a save that only a hidden file has after a kill is kept", () =>
  withForest(OLD, async (lib, id) => {
    await exportAll(lib);
    await editPackShown(lib.ctx, id, { vendor: "Vendor" });
    await requestExport(lib.ctx);
    const saved = JSON.stringify(sidecarJson({ name: "Forest", description: "Saved just now." }));
    // Written into the old file, whose only name is the hidden one when the process ends.
    let isNamed = false;
    await exportUntil(lib, (call) => {
      if (call === "rename") isNamed = true;
      return isNamed && call !== "rename";
    });
    const hidden = (await namesIn(lib)).filter((name) => name.startsWith(".satchel-export-"));
    assert.equal(hidden.length, 1);
    await writeFile(await lib.inDownloads(hidden[0] ?? ""), saved);
    await scan(lib);
    await runJobs(lib);
    assert.deepEqual([await read(lib, ORIGINAL), await read(lib, SECOND)], [OLD, saved]);
    assert.ok(!(await namesIn(lib)).some((name) => name.startsWith(".")));
  }));

test("AC-S25 AC-S38 nothing stays hidden after a kill when the folder was renamed since", async (t) => {
  const saved = JSON.stringify(sidecarJson({ name: "Forest", description: "Saved just now." }));
  for (const isSaved of [false, true]) {
    await t.test(isSaved ? "with a late save" : "without one", { timeout: 60_000 }, () =>
      withImportLibrary(async (lib) => {
        const { ctx } = lib;
        await mkdir(await lib.inDownloads("sorted"));
        await writeZip(await lib.inDownloads("sorted/forest.zip"), { "a.dat": "a" });
        await writeSidecar(lib, "sorted/forest.zip", OLD);
        await scanAndImport(lib);
        await exportAll(lib);
        const { id } = await ctx.db.selectFrom("packs").select("id").executeTakeFirstOrThrow();
        await editPackShown(ctx, id, { vendor: "Vendor" });
        await requestExport(ctx);
        const fails = (call: string, path: string) => call === "rm" && path.endsWith("-old");
        const isKilled = await exportUntil(lib, fails);
        assert.equal(isKilled, true);
        const old = (await readdir(await lib.inDownloads("sorted"))).find((n) =>
          n.endsWith("-old"),
        );
        assert.ok(old);
        if (isSaved) await writeFile(await lib.inDownloads(`sorted/${old}`), saved);
        await rename(await lib.inDownloads("sorted"), await lib.inDownloads("kept"));
        await scan(lib);
        await runJobs(lib);
        assert.deepEqual((await readExport(ctx))?.leftOut, []);
        const names = ["forest.zip", SIDECAR, ORIGINAL, ...(isSaved ? [SECOND] : [])].sort();
        assert.deepEqual((await readdir(await lib.inDownloads("kept"))).sort(), names);
        if (isSaved) assert.equal(await read(lib, `kept/${SECOND}`), saved);
      }),
    );
  }
});
