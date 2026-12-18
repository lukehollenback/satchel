import assert from "node:assert/strict";
import { chmod, rename, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import type { Context } from "../../src/context.ts";
import { SIDECAR_PAUSE_MS } from "../../src/import/find-sidecar.ts";
import { createImportHandlers } from "../../src/import/import-archive.ts";
import { requestSidecar } from "../../src/query/sidecars.ts";
import { CAN_DENY_READING, denyReading } from "../support/access.ts";
import { writeZip } from "../support/archives.ts";
import { dumpLibrary } from "../support/dump.ts";
import { type FsHook, withFsHook } from "../support/fs-hook.ts";
import {
  archiveRows,
  assetRows,
  fileRows,
  filesUnder,
  type ImportLibrary,
  leaveKilled,
  packRows,
  runJobs,
  scan,
  scanAndImport,
  withImportLibrary,
} from "../support/importing.ts";
import { withQueryHook, writtenTable } from "../support/query-hook.ts";
import { sidecarJson, writeSidecar } from "../support/sidecars.ts";

function jobStates({ db }: Context) {
  return db
    .selectFrom("jobs")
    .select(["state", "error"])
    .where("type", "=", "apply-sidecar")
    .orderBy("id")
    .execute();
}

async function only(lib: ImportLibrary) {
  const [archive, ...others] = await archiveRows(lib.ctx);
  assert.ok(archive && others.length === 0, "Expected one archive.");
  return archive;
}

async function packName(lib: ImportLibrary): Promise<string | undefined> {
  return (await packRows(lib.ctx))[0]?.name;
}

/** A library with one imported pack of two files, and no sidecar yet. */
function withPack(run: (lib: ImportLibrary) => Promise<void>): Promise<void> {
  return withImportLibrary(async (lib) => {
    await writeZip(await lib.inDownloads("pack.zip"), { "oak.dat": "oak", "elm.dat": "elm" });
    await scanAndImport(lib);
    await run(lib);
  });
}

test("a sidecar that appears beside an unchanged archive is applied once by the next scan", () =>
  withPack(async (lib) => {
    await writeSidecar(lib, "pack.zip", sidecarJson({ collection: "Tiles" }));
    const result = await scan(lib);
    assert.deepEqual([result.queued, result.known], [0, 1]);
    await scan(lib);
    assert.deepEqual(await jobStates(lib.ctx), [{ state: "queued", error: null }]);
    await runJobs(lib);
    assert.equal(await packName(lib), "Forest Tiles");
    const archive = await only(lib);
    assert.match(archive.sidecar_sha256 ?? "", /^[0-9a-f]{64}$/);
    assert.equal(archive.sidecar_path, "pack.zip.satchel.json");
    const report = JSON.parse(archive.report ?? "");
    assert.equal(report.files, 2, "The import's own report stays.");
    assert.equal(report.sidecar.matchedEntries, 0);

    await scanAndImport(lib);
    assert.equal((await jobStates(lib.ctx)).length, 1);
    assert.deepEqual(await only(lib), archive, "A scan that finds nothing new writes nothing.");
  }));

test("a sidecar that was applied by the import is not applied again", () =>
  withImportLibrary(async (lib) => {
    await writeZip(await lib.inDownloads("pack.zip"), { "oak.dat": "oak" });
    await writeSidecar(lib, "pack.zip", sidecarJson());
    await scanAndImport(lib);
    const archive = await only(lib);
    await scanAndImport(lib);
    assert.deepEqual(await only(lib), archive);
    assert.deepEqual(await jobStates(lib.ctx), []);
  }));

test("AC-A12 a late sidecar that was started 3 times is refused, until it changes or a person asks", () =>
  withPack(async (lib) => {
    const error =
      "Applying the sidecar was interrupted 3 times and was not tried again. Use apply-sidecar.";
    await writeSidecar(lib, "pack.zip", sidecarJson({ name: "One" }));
    await scan(lib);
    await leaveKilled(lib, "apply-sidecar", 3);
    await scanAndImport(lib);
    assert.deepEqual(await jobStates(lib.ctx), [{ state: "failed", error }]);
    assert.deepEqual([await packName(lib), (await only(lib)).sidecar_error], ["Pack", error]);
    await scanAndImport(lib);
    assert.equal((await jobStates(lib.ctx)).length, 1, "a scan does not try it again");

    // The process died after the refusal was stored and before its job was failed.
    await lib.ctx.db
      .updateTable("jobs")
      .set({ state: "running" })
      .where("type", "=", "apply-sidecar")
      .execute();
    await requestSidecar(lib.ctx, (await only(lib)).id);
    await runJobs(lib);
    assert.deepEqual([await packName(lib), (await only(lib)).sidecar_error], ["One", null]);
  }));

test("AC-S12 a late sidecar is left for the next scan when the archive is another one by now", () =>
  withPack(async (lib) => {
    await writeSidecar(lib, "pack.zip", sidecarJson({ name: "One" }));
    await scan(lib);
    // Another archive takes the place of the one that was scanned, and the sidecar may be its own.
    await writeZip(await lib.inDownloads("pack.zip"), { "other.dat": "other content" });
    await runJobs(lib);
    const [job] = await jobStates(lib.ctx);
    assert.equal(job?.state, "failed");
    assert.match(job?.error ?? "", /"pack\.zip" is gone or changed after it was scanned/);
    const archive = await only(lib);
    assert.deepEqual(
      [await packName(lib), archive.sidecar_sha256, archive.sidecar_error],
      ["Pack", null, null],
    );

    // A person who asks gets the same answer.
    await requestSidecar(lib.ctx, archive.id);
    await runJobs(lib);
    assert.deepEqual([await packName(lib), (await jobStates(lib.ctx)).length], ["Pack", 2]);

    await writeZip(await lib.inDownloads("pack.zip"), { "oak.dat": "oak", "elm.dat": "elm" });
    await scanAndImport(lib);
    await scanAndImport(lib);
    assert.equal(await packName(lib), "One", "the next scan finds the archive and applies it");
  }));

test("AC-S12 applying an unchanged sidecar says that nothing changed", () =>
  withPack(async (lib) => {
    await writeSidecar(lib, "pack.zip", sidecarJson());
    await scan(lib);
    const { id } = await only(lib);
    const apply = createImportHandlers(lib.ctx, lib.config)["apply-sidecar"];
    assert.equal(await apply({ archiveId: id }, { attempts: 1 }), "applied");
    const before = await only(lib);
    assert.equal(await apply({ archiveId: id }, { attempts: 1 }), "unchanged");
    assert.deepEqual(await only(lib), before);
  }));

test("a changed sidecar waits for a person, who applies it", () =>
  withPack(async (lib) => {
    await writeSidecar(lib, "pack.zip", sidecarJson({ name: "One" }));
    await scanAndImport(lib);
    await writeSidecar(lib, "pack.zip", sidecarJson({ name: "Two" }));
    await scanAndImport(lib);
    const { id, sidecar_pending } = await only(lib);
    assert.deepEqual([await packName(lib), sidecar_pending], ["One", 1]);

    await writeSidecar(lib, "pack.zip", sidecarJson({ name: "One" }));
    await scanAndImport(lib);
    assert.equal((await only(lib)).sidecar_pending, 0, "It is the applied one again.");

    await writeSidecar(lib, "pack.zip", sidecarJson({ name: "Two" }));
    await scan(lib);
    await requestSidecar(lib.ctx, id);
    await runJobs(lib);
    assert.deepEqual([await packName(lib), (await only(lib)).sidecar_pending], ["Two", 0]);
    await scan(lib);
    assert.equal((await only(lib)).sidecar_pending, 0);
  }));

test("AC-U13 a listed sidecar is listed anew only when it changes again", () =>
  withPack(async (lib) => {
    await writeSidecar(lib, "pack.zip", sidecarJson({ name: "One" }));
    await scanAndImport(lib);
    assert.equal((await only(lib)).sidecar_listed, null);
    await writeSidecar(lib, "pack.zip", sidecarJson({ name: "Two" }));
    await scan(lib);
    const first = await only(lib);
    assert.match(first.sidecar_listed ?? "", /^[0-9a-f]{64}$/);
    await scan(lib);
    assert.deepEqual(await only(lib), first, "A scan that finds nothing new writes nothing.");

    await writeSidecar(lib, "pack.zip", sidecarJson({ name: "Three" }));
    await scan(lib);
    const second = await only(lib);
    assert.equal(second.sidecar_pending, 1);
    assert.notEqual(second.sidecar_listed, first.sidecar_listed);

    await writeSidecar(lib, "pack.zip", "{ not json");
    await scan(lib);
    await requestSidecar(lib.ctx, second.id);
    await runJobs(lib);
    const refused = await only(lib);
    assert.deepEqual([refused.sidecar_pending, refused.sidecar_listed], [0, null]);

    await writeSidecar(lib, "pack.zip", sidecarJson({ name: "Three" }));
    await scan(lib);
    await requestSidecar(lib.ctx, second.id);
    await runJobs(lib);
    const applied = await only(lib);
    assert.deepEqual([applied.sidecar_pending, applied.sidecar_listed], [0, null]);
  }));

test("a sidecar that is gone is no longer listed, and what it said stays", () =>
  withPack(async (lib) => {
    const path = await writeSidecar(lib, "pack.zip", sidecarJson({ name: "One" }));
    await scanAndImport(lib);
    await writeSidecar(lib, "pack.zip", sidecarJson({ name: "Two" }));
    await scan(lib);
    await rm(path);
    await scan(lib);
    const { sidecar_pending, sidecar_listed, sidecar_path } = await only(lib);
    assert.deepEqual(
      [sidecar_pending, sidecar_listed, sidecar_path, await packName(lib)],
      [0, null, null, "One"],
    );
  }));

test("a sidecar that moved along with its archive is still the applied one", () =>
  withPack(async (lib) => {
    const path = await writeSidecar(lib, "pack.zip", sidecarJson());
    await scanAndImport(lib);
    await rename(await lib.inDownloads("pack.zip"), await lib.inDownloads("sub/new.zip"));
    await rename(path, await lib.inDownloads("sub/new.zip.satchel.json"));
    assert.equal((await scanAndImport(lib)).moved, 1);
    const archive = await only(lib);
    assert.deepEqual(
      [archive.sidecar_path, archive.sidecar_pending],
      ["sub/new.zip.satchel.json", 0],
    );
    assert.equal((await jobStates(lib.ctx)).length, 1);
  }));

test("AC-S7 a late invalid sidecar fails with the reason, changes nothing, and is tried once", () =>
  withPack(async (lib) => {
    const before = await dumpLibrary(lib.ctx);
    await writeSidecar(lib, "pack.zip", sidecarJson({ status: "great" }));
    await scanAndImport(lib);
    const [job] = await jobStates(lib.ctx);
    assert.equal(job?.state, "failed");
    assert.match(job?.error ?? "", /pack\.zip\.satchel\.json.*pack\.status → /);
    assert.match((await only(lib)).sidecar_error ?? "", /pack\.status → /);
    assert.equal((await only(lib)).state, "imported");
    assert.deepEqual(await dumpLibrary(lib.ctx), before);
    await scanAndImport(lib);
    assert.equal((await jobStates(lib.ctx)).length, 1);

    await writeSidecar(lib, "pack.zip", sidecarJson({ status: "analyzed" }));
    await scanAndImport(lib);
    assert.equal(await packName(lib), "Forest Tiles");
    assert.equal((await only(lib)).sidecar_error, null);
  }));

test("a sidecar that was invalid at import is applied once it is corrected", () =>
  withImportLibrary(async (lib) => {
    await writeZip(await lib.inDownloads("pack.zip"), { "oak.dat": "oak" });
    await writeSidecar(lib, "pack.zip", "{ not json");
    await scanAndImport(lib);
    assert.match((await only(lib)).sidecar_error ?? "", /not valid JSON/);
    await scanAndImport(lib);
    assert.deepEqual(await jobStates(lib.ctx), []);
    await writeSidecar(lib, "pack.zip", sidecarJson());
    await scanAndImport(lib);
    assert.equal(await packName(lib), "Forest Tiles");
  }));

test("AC-I2 a held archive is imported once a sidecar speaks for it", () =>
  withImportLibrary(async (lib) => {
    await writeZip(await lib.inDownloads("forest_v1.zip"), { "a.dat": "a" });
    await scanAndImport(lib);
    await writeZip(await lib.inDownloads("forest_v2.zip"), { "b.dat": "b" });
    await scanAndImport(lib);
    assert.equal((await archiveRows(lib.ctx))[1]?.state, "held");
    await writeSidecar(lib, "forest_v2.zip", sidecarJson());
    const result = await scanAndImport(lib);
    assert.deepEqual([result.queued, result.known], [1, 1]);
    const [first, second] = await archiveRows(lib.ctx);
    assert.deepEqual([second?.state, second?.possible_update_of], ["imported", first?.pack_id]);
    assert.deepEqual(await filesUnder(lib.inLibrary("unsorted/forest-tiles")), ["b.dat"]);
  }));

test("AC-I2 a sidecar that cannot be used neither stops a hold nor ends one", () =>
  withImportLibrary(async (lib) => {
    await writeZip(await lib.inDownloads("forest_v1.zip"), { "a.dat": "a" });
    await scanAndImport(lib);
    await writeZip(await lib.inDownloads("forest_v2.zip"), { "b.dat": "b" });
    await writeSidecar(lib, "forest_v2.zip", "{}");
    const second = async () => (await archiveRows(lib.ctx))[1];
    await scanAndImport(lib);
    assert.equal((await second())?.state, "held");
    assert.match((await second())?.sidecar_error ?? "", /format → /);
    const held = await second();
    assert.equal((await scanAndImport(lib)).queued, 0);
    assert.deepEqual(await second(), held, "It is not tried again.");

    const path = await writeSidecar(lib, "forest_v2.zip", "{ broken");
    assert.equal((await scanAndImport(lib)).queued, 0);
    assert.deepEqual([(await second())?.state, await jobStates(lib.ctx)], ["held", []]);
    assert.match((await second())?.sidecar_error ?? "", /not valid JSON/);
    await rm(path);
    await scan(lib);
    assert.equal((await second())?.sidecar_error, null);

    await writeSidecar(lib, "forest_v2.zip", sidecarJson());
    await scanAndImport(lib);
    assert.equal((await second())?.state, "imported");
  }));

test("AC-I7 a sidecar that is still being written is left for the next scan", () =>
  withPack(async (lib) => {
    const path = await writeSidecar(lib, "pack.zip", '{ "format":');
    const running = scan(lib, 400);
    await delay(100);
    await writeFile(path, JSON.stringify(sidecarJson()));
    assert.deepEqual((await running).unsettled, ["pack.zip.satchel.json"]);
    assert.deepEqual(await jobStates(lib.ctx), []);

    await writeZip(await lib.inDownloads("new.zip"), { "n.dat": "n" });
    const second = await writeSidecar(lib, "new.zip", '{ "format":');
    const again = scan(lib, 400);
    await delay(100);
    await writeFile(second, JSON.stringify(sidecarJson({ name: "New" })));
    assert.deepEqual((await again).unsettled, ["new.zip"], "Its archive waits for it too.");
    await scanAndImport(lib);
    const names = (await packRows(lib.ctx)).map((pack) => pack.name);
    assert.deepEqual(names, ["Forest Tiles", "New"]);
  }));

/**
 * Imports an archive whose sidecar was cut off after the scan, and runs `write` at each wait of the
 * import with the number of that wait. Gives how often it waited.
 */
async function importWhileWriting(
  lib: ImportLibrary,
  write: (path: string, wait: number) => Promise<unknown>,
  hook: FsHook = {},
): Promise<number> {
  await writeZip(await lib.inDownloads("pack.zip"), { "a.dat": "a" });
  const path = await writeSidecar(lib, "pack.zip", sidecarJson());
  await scan(lib);
  await writeFile(path, '{ "format":');
  let waits = 0;
  const pause = async (): Promise<void> => {
    waits += 1;
    await write(path, waits);
  };
  const run = createImportHandlers(lib.ctx, lib.config, { pause })["import-archive"];
  const { id } = await only(lib);
  await withFsHook(hook, () => run({ archiveId: id }, { attempts: 1 }));
  assert.equal((await only(lib)).state, "imported");
  return waits;
}

const COMPLETE = JSON.stringify(sidecarJson({ collection: "Tiles" }));

test("AC-S14 an import waits for a sidecar that is still being written, and applies it", () =>
  withImportLibrary(async (lib) => {
    const waits = await importWhileWriting(lib, (path, wait) =>
      writeFile(path, wait === 3 ? COMPLETE : COMPLETE.slice(0, wait * 20)),
    );
    assert.equal(waits, 3);
    assert.equal((await only(lib)).sidecar_error, null);
    assert.equal((await packRows(lib.ctx))[0]?.root_path, "tiles/forest-tiles");
  }));

test("AC-S14 an import waits for a sidecar that another program holds", () =>
  withImportLibrary(async (lib) => {
    let isHeld = true;
    const beforeOpen = async (path: string): Promise<void> => {
      if (!isHeld || !path.endsWith(".satchel.json")) return;
      throw Object.assign(new Error("EBUSY: open"), { code: "EBUSY" });
    };
    const write = async (path: string, wait: number): Promise<void> => {
      await writeFile(path, COMPLETE);
      isHeld = wait < 2;
    };
    assert.equal(await importWhileWriting(lib, write, { beforeOpen }), 2);
    assert.equal(await packName(lib), "Forest Tiles");
  }));

test("AC-S14 a sidecar that stays unusable is refused after one wait, and applied once it changed", () =>
  withImportLibrary(async (lib) => {
    assert.equal(await importWhileWriting(lib, async () => {}), 1);
    assert.match((await only(lib)).sidecar_error ?? "", /not valid JSON/);
    assert.equal(await packName(lib), "Pack");
    await writeSidecar(lib, "pack.zip", sidecarJson());
    await scanAndImport(lib);
    assert.equal(await packName(lib), "Forest Tiles");
  }));

test("AC-S14 a sidecar that never stops changing is refused after 30 seconds of waiting", () =>
  withImportLibrary(async (lib) => {
    const waits = await importWhileWriting(lib, (path, wait) => writeFile(path, `{ ${wait}`));
    assert.equal(waits * SIDECAR_PAUSE_MS, 30_000);
    assert.match((await only(lib)).sidecar_error ?? "", /not valid JSON/);
  }));

test("AC-S14 a sidecar that another program never lets go is refused, and applied once it is free", () =>
  withImportLibrary(async (lib) => {
    const beforeOpen = async (path: string): Promise<void> => {
      if (!path.endsWith(".satchel.json")) return;
      throw Object.assign(new Error("EBUSY: open"), { code: "EBUSY" });
    };
    const write = (path: string) => writeFile(path, COMPLETE);
    const waits = await importWhileWriting(lib, write, { beforeOpen });
    assert.equal(waits * SIDECAR_PAUSE_MS, 30_000);
    const { sidecar_error, report } = await only(lib);
    const problem = '"pack.zip.satchel.json" was not applied. Another program is using it.';
    assert.equal(sidecar_error, problem);
    assert.deepEqual(JSON.parse(report ?? "").warnings, [problem]);
    assert.equal(await packName(lib), "Pack");
    await scanAndImport(lib);
    assert.equal((await only(lib)).sidecar_error, null);
    assert.equal(await packName(lib), "Forest Tiles");
  }));

test("AC-S14 a sidecar that goes away while the import waits is no sidecar", () =>
  withImportLibrary(async (lib) => {
    assert.equal(await importWhileWriting(lib, (path) => rm(path)), 1);
    assert.equal((await only(lib)).sidecar_error, null);
  }));

test("a sidecar that is a link, too large or unreadable is refused without being read", async (t) => {
  const refused = async (make: (path: string, lib: ImportLibrary) => Promise<void>, why: RegExp) =>
    withPack(async (lib) => {
      const path = await lib.inDownloads("pack.zip.satchel.json");
      await make(path, lib);
      await scanAndImport(lib);
      assert.match((await only(lib)).sidecar_error ?? "", why);
      assert.equal(await packName(lib), "Pack");
      await scanAndImport(lib);
      assert.equal((await jobStates(lib.ctx)).length, 1);
      await chmod(path, 0o600).catch(() => {});
      await rm(path);
      await writeSidecar(lib, "pack.zip", sidecarJson());
      await scanAndImport(lib);
      assert.equal(await packName(lib), "Forest Tiles");
    });
  await t.test("a link", () =>
    refused(async (path, lib) => {
      const target = lib.inLibrary("elsewhere.json");
      await writeFile(target, JSON.stringify(sidecarJson()));
      await symlink(target, path);
    }, /link/),
  );
  await t.test("too large", () =>
    refused(async (path) => {
      await writeFile(path, "");
      await truncate(path, 33 * 1024 * 1024);
    }, /32 MiB/),
  );
  await t.test("not text", () =>
    refused((path) => writeFile(path, Buffer.from([0x7b, 0xff, 0xfe])), /UTF-8/),
  );
  if (CAN_DENY_READING) {
    await t.test("no access", () =>
      refused(async (path) => {
        await writeFile(path, "{}");
        denyReading(path);
      }, /denied/),
    );
  }
});

test("a linked sidecar at import is refused with a warning, and the pack imports", () =>
  withImportLibrary(async (lib) => {
    await writeZip(await lib.inDownloads("sub/pack.zip"), { "oak.dat": "oak" });
    const target = lib.inLibrary("elsewhere.json");
    await writeFile(target, JSON.stringify(sidecarJson()));
    await symlink(target, await lib.inDownloads("sub/pack.zip.satchel.json"));
    await scanAndImport(lib);
    const { state, report } = await only(lib);
    assert.equal(state, "imported");
    assert.match(JSON.parse(report ?? "").warnings.join(), /link/);
    assert.equal(await packName(lib), "Pack");
  }));

test("AC-A4 AC-S2 a late application that dies before its commit leaves nothing, and runs again", () =>
  withPack(async (lib) => {
    const entry = { name: "Both", files: ["oak.dat", "elm.dat"], tags: ["tree"] };
    const before = await dumpLibrary(lib.ctx);
    await writeSidecar(lib, "pack.zip", sidecarJson({ license: { name: "Local" } }, [entry]));
    await scan(lib);
    const { id } = await only(lib);
    // The last write of the job is the one to the archive, after everything else.
    const dying = withQueryHook(lib.ctx, {
      before: (node) => {
        if (writtenTable(node) === "archives") throw new Error("Injected failure.");
      },
    });
    const applyWith = (ctx: Context) =>
      createImportHandlers(ctx, lib.config)["apply-sidecar"]({ archiveId: id }, { attempts: 1 });
    await assert.rejects(async () => applyWith(dying), /Injected/);
    assert.deepEqual(await dumpLibrary(lib.ctx), before);

    await runJobs(lib);
    const after = await dumpLibrary(lib.ctx);
    assert.equal((await assetRows(lib.ctx))[0]?.name, "Both");
    const events = () => lib.ctx.db.selectFrom("events").select("id").execute();
    const recorded = (await events()).length;
    // A crash after the commit and before the job was marked done runs it once more.
    await applyWith(lib.ctx);
    assert.deepEqual(await dumpLibrary(lib.ctx), after);
    assert.equal((await events()).length, recorded);
  }));

test("AC-A4 an import that dies while its sidecar is applied starts over and gives the same pack", () =>
  withImportLibrary(async (lib) => {
    await writeZip(await lib.inDownloads("pack.zip"), { "oak.dat": "oak", "elm.dat": "elm" });
    const entry = { name: "Both", files: ["oak.dat", "elm.dat"], tags: ["tree"] };
    const pack = { collection: "Tiles", license: { name: "Local" }, tags: ["forest"] };
    await writeSidecar(lib, "pack.zip", sidecarJson(pack, [entry]));
    for (const table of ["collections", "licenses", "tags", "asset_tags"]) {
      const dying = withQueryHook(lib.ctx, {
        before: (node) => {
          if (writtenTable(node) === table) throw new Error("Injected failure.");
        },
      });
      await scan(lib);
      const { id } = await only(lib);
      const run = createImportHandlers(dying, lib.config)["import-archive"];
      await assert.rejects(async () => run({ archiveId: id }, { attempts: 1 }), /Injected/);
      assert.equal((await fileRows(lib.ctx)).length, 0, table);
      for (const name of ["collections", "tags", "asset_tags"] as const) {
        assert.equal((await lib.ctx.db.selectFrom(name).select("id").execute()).length, 0, table);
      }
      await lib.ctx.db.updateTable("archives").set({ state: "queued", error: null }).execute();
    }
    await runJobs(lib);
    assert.equal((await only(lib)).state, "imported");
    assert.equal((await packRows(lib.ctx))[0]?.root_path, "tiles/forest-tiles");
    assert.deepEqual(await filesUnder(lib.inLibrary("tiles")), [
      "forest-tiles/elm.dat",
      "forest-tiles/oak.dat",
    ]);
  }));

test("only an imported archive can take a sidecar, and the sidecar must be there", () =>
  withPack(async (lib) => {
    const { id } = await only(lib);
    await assert.rejects(requestSidecar(lib.ctx, "missing"), /does not exist/);
    await requestSidecar(lib.ctx, id);
    await runJobs(lib);
    assert.match((await jobStates(lib.ctx))[0]?.error ?? "", /no sidecar/);
    await lib.ctx.db.updateTable("archives").set({ state: "held" }).execute();
    await assert.rejects(requestSidecar(lib.ctx, id), /not imported/);
  }));
