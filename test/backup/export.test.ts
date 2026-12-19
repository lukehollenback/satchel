import assert from "node:assert/strict";
import { readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { createBackupHandlers } from "../../src/backup/jobs.ts";
import type { Context } from "../../src/context.ts";
import { inTransaction } from "../../src/db/database.ts";
import { createImportHandlers } from "../../src/import/import-archive.ts";
import { JobRunner } from "../../src/jobs/job-runner.ts";
import { dismissInboxItem, listInbox } from "../../src/query/inbox.ts";
import { EXPORT_JOB, readExport, requestExport } from "../../src/query/sidecar-exports.ts";
import { requestSidecar } from "../../src/query/sidecars.ts";
import { parseSidecar } from "../../src/sidecar/schema.ts";
import { MAX_SIDECAR_BYTES } from "../../src/sidecar/sidecar-file.ts";
import { writeZip } from "../support/archives.ts";
import { exportAll } from "../support/backups.ts";
import { deferred } from "../support/deferred.ts";
import { dumpLibrary } from "../support/dump.ts";
import { type FsHook, withFsHook } from "../support/fs-hook.ts";
import {
  archiveRows,
  type ImportLibrary,
  leaveKilled,
  packRows,
  runJobs,
  scan,
  scanAndImport,
  withImportLibrary,
  writeTree,
} from "../support/importing.ts";
import { growPack } from "../support/large-packs.ts";
import { sidecarJson, writeSidecar } from "../support/sidecars.ts";

const SUFFIX = ".satchel.json";

async function addZip(lib: ImportLibrary, name: string): Promise<void> {
  // With the same paths, one could be an update of another.
  const files = { [`elm-${name}.dat`]: name, [`oak-${name}.dat`]: name };
  await writeZip(await lib.inDownloads(`${name}.zip`), files);
}

async function withPacks(
  names: readonly string[],
  run: (lib: ImportLibrary) => Promise<void>,
): Promise<void> {
  await withImportLibrary(async (lib) => {
    for (const name of names) await addZip(lib, name);
    await scanAndImport(lib);
    await run(lib);
  });
}

async function packIdOf({ ctx }: ImportLibrary, name: string): Promise<string> {
  return (await packRows(ctx)).find((pack) => pack.name === name)?.id ?? assert.fail(name);
}

async function rowOf({ ctx }: ImportLibrary, path: string) {
  return (await archiveRows(ctx)).find((row) => row.path === path) ?? assert.fail(path);
}

const read = async (lib: ImportLibrary, name: string): Promise<string> =>
  readFile(await lib.inDownloads(`${name}.zip${SUFFIX}`), "utf8");

const namesIn = async (lib: ImportLibrary): Promise<readonly string[]> =>
  (await readdir(lib.config.downloadsDir)).sort();

const jobsOf = ({ db }: Context, type: string) =>
  db.selectFrom("jobs").select(["state", "error"]).where("type", "=", type).orderBy("id").execute();

const countEvents = async ({ db }: Context): Promise<number> =>
  (await db.selectFrom("events").select("id").where("type", "!=", "job.ended").execute()).length;

test("AC-S9 AC-S18 an export writes a sidecar for each pack and changes nothing else", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    await addZip(lib, "forest");
    const { downloadsDir } = lib.config;
    await writeTree(downloadsDir, { "Castle 1.2/wall.dat": "wall", "Castle 1.2/gate.dat": "gate" });
    await scanAndImport(lib);
    const before = await dumpLibrary(ctx);
    const events = await countEvents(ctx);
    const done = await exportAll(lib);
    assert.deepEqual(
      [done.done, done.total, done.written, done.unchanged, done.leftOut, done.moreLeftOut],
      [2, 2, 2, 0, [], 0],
    );
    assert.ok(done.finishedAt && done.finishedAt >= done.startedAt);
    assert.deepEqual(
      await namesIn(lib),
      ["Castle 1.2", `Castle 1.2${SUFFIX}`, "forest.zip", `forest.zip${SUFFIX}`].sort(),
    );
    const sidecar = parseSidecar(await read(lib, "forest"));
    assert.deepEqual(
      [sidecar.pack.name, sidecar.complete, sidecar.assets?.map((asset) => asset.files)],
      ["Forest", true, [["elm-forest.dat"], ["oak-forest.dat"]]],
    );
    assert.equal(sidecar.archive.sha256, (await rowOf(lib, "forest.zip")).sha256);

    // A restart reads everything again from the database and the disk.
    await scanAndImport(lib);
    assert.deepEqual(await jobsOf(ctx, "apply-sidecar"), []);
    assert.deepEqual(await dumpLibrary(ctx), before);
    assert.equal(await countEvents(ctx), events);
    assert.ok(!(await listInbox(ctx)).some((item) => item.type.startsWith("sidecar")));

    const { mtimeMs } = await stat(await lib.inDownloads(`forest.zip${SUFFIX}`));
    const again = await exportAll(lib);
    assert.deepEqual([again.written, again.unchanged], [0, 2]);
    const now = await stat(await lib.inDownloads(`forest.zip${SUFFIX}`));
    assert.equal(now.mtimeMs, mtimeMs, "The same content is not written again.");
  }));

test("AC-S17 a sidecar that nobody took over is never replaced, and the pack is named", () =>
  withPacks(["changed", "refused", "unread", "gone", "other", "fine"], async (lib) => {
    const { ctx } = lib;
    await writeSidecar(lib, "changed.zip", sidecarJson({ name: "Changed" }));
    await writeSidecar(lib, "refused.zip", "{ broken");
    await scanAndImport(lib);
    const contents = {
      changed: JSON.stringify(sidecarJson({ name: "Changed", version: "2" })),
      refused: "{ broken",
      unread: JSON.stringify(sidecarJson({ name: "Unread" })),
    };
    await writeSidecar(lib, "changed.zip", contents.changed);
    await scan(lib);
    // No scan saw this one.
    await writeSidecar(lib, "unread.zip", contents.unread);
    await rm(await lib.inDownloads("gone.zip"));
    await writeZip(await lib.inDownloads("other.zip"), { "new.dat": "other content" });

    const done = await exportAll(lib);
    assert.deepEqual([done.done, done.total, done.written], [6, 6, 1]);
    assert.deepEqual(
      done.leftOut.map((pack) => [pack.packName, pack.reason]),
      [
        ["Changed", "Its sidecar changed and was not applied. Apply or remove it."],
        ["Gone", "Its archive is not in the downloads folder any more, or was changed there."],
        ["Other", "Its archive is not in the downloads folder any more, or was changed there."],
        ["Refused", "Its sidecar cannot be used. Correct or remove it."],
        ["Unread", "Its sidecar changed and was not applied. Apply or remove it."],
      ],
    );
    for (const [name, content] of Object.entries(contents)) {
      assert.equal(await read(lib, name), content, name);
    }
    const hidden = (await namesIn(lib)).filter((name) => name.startsWith("."));
    assert.deepEqual(hidden, []);
    const names = await namesIn(lib);
    assert.ok(!names.includes(`gone.zip${SUFFIX}`) && !names.includes(`other.zip${SUFFIX}`));
    assert.equal((await jobsOf(ctx, EXPORT_JOB)).at(-1)?.state, "done");
  }));

test("AC-S27 claims of a person in a sidecar are kept until the notice about them is dismissed", () =>
  withPacks(["forest"], async (lib) => {
    const { ctx } = lib;
    const claims = JSON.stringify(sidecarJson({ name: "Forest", status: "reviewed" }));
    await writeSidecar(lib, "forest.zip", claims);
    await scanAndImport(lib);
    const refused = await exportAll(lib);
    assert.match(
      refused.leftOut[0]?.reason ?? "",
      /claims what only a person can say\. Restore it/,
    );
    assert.equal(await read(lib, "forest"), claims);

    const item = (await listInbox(ctx)).find(({ type }) => type === "sidecar-claims");
    await dismissInboxItem(ctx, item?.key ?? "", item?.fingerprint ?? "");
    assert.equal((await exportAll(lib)).written, 1);
    const sidecar = parseSidecar(await read(lib, "forest"));
    assert.equal(sidecar.pack.status, "analyzed");
    assert.equal((await rowOf(lib, "forest.zip")).sidecar_claims_at, null);
  }));

test("AC-S33 claims are kept, although an older version applied them or they were away", () =>
  withPacks(["old", "away", "plain"], async (lib) => {
    const { ctx, config } = lib;
    const claims = JSON.stringify(sidecarJson({ status: "reviewed" }));
    for (const name of ["old", "away"]) await writeSidecar(lib, `${name}.zip`, claims);
    await writeSidecar(lib, "plain.zip", sidecarJson({ name: "Plain" }));
    await scanAndImport(lib);
    // An older version did not write down what it lowered.
    await ctx.db
      .updateTable("archives")
      .set({ sidecar_trust: "unknown", sidecar_claims_at: null })
      .where("path", "in", ["old.zip", "plain.zip"])
      .execute();
    const path = await lib.inDownloads(`away.zip${SUFFIX}`);
    const elsewhere = join(config.libraryRoot, "away.json");
    await rename(path, elsewhere);
    await scan(lib);
    await rename(elsewhere, path);

    const done = await exportAll(lib);
    assert.equal(done.written, 1);
    assert.deepEqual(
      done.leftOut.map(({ reason }) => /claims what only a person can say/.test(reason)),
      [true, true],
    );
    for (const name of ["old", "away"]) assert.equal(await read(lib, name), claims);

    const events = await countEvents(ctx);
    await scan(lib);
    assert.notEqual(await countEvents(ctx), events, "Open pages learn of it.");
    const item = (await listInbox(ctx)).find(({ type }) => type === "sidecar-claims");
    assert.equal(item?.type === "sidecar-claims" && item.packs.length, 2);
    const row = await rowOf(lib, "old.zip");
    assert.equal(row.sidecar_trust, "lost");
    await scan(lib);
    assert.deepEqual(await rowOf(lib, "old.zip"), row, "It is read once.");
    await dismissInboxItem(ctx, item?.key ?? "", item?.fingerprint ?? "");
    assert.equal((await exportAll(lib)).written, 2);
  }));

test("AC-S33 a sidecar that is gone when the export comes to it keeps nothing back", () =>
  withPacks(["forest"], async (lib) => {
    await writeSidecar(lib, "forest.zip", sidecarJson({ status: "reviewed" }));
    await scanAndImport(lib);
    await rm(await lib.inDownloads(`forest.zip${SUFFIX}`));
    assert.equal((await exportAll(lib)).written, 1);
    assert.equal((await rowOf(lib, "forest.zip")).sidecar_claims_at, null);
  }));

/** Runs an export in which each disk change that `isStep` names ends the process. */
async function exportUntil(lib: ImportLibrary, fails: (call: string, path: string) => boolean) {
  const died = deferred();
  const never = new Promise<never>(() => {});
  const hook: FsHook = {
    before: async (call, path) => {
      if (!fails(call, path)) return;
      died.resolve();
      await never;
    },
  };
  await withFsHook(hook, async () => {
    const running = createBackupHandlers(lib.ctx, lib.config)[EXPORT_JOB];
    const row = await lib.ctx.db
      .selectFrom("sidecar_exports")
      .selectAll()
      .executeTakeFirstOrThrow();
    void running({ exportId: row.id, part: row.part }, { attempts: 1 });
    await died.promise;
  });
  await leaveKilled(lib, EXPORT_JOB, 1);
}

test("AC-S17 AC-S25 an export that is killed at any step leaves a whole sidecar, and goes on", async (t) => {
  const steps = {
    "before anything is written": (call: string) => call === "writeFile",
    "before the flush": (call: string, path: string) => call === "sync" && path.includes("export-"),
    "before it has its name": (call: string) => call === "rename" || call === "link",
    "after it has its name": (call: string, path: string) =>
      call === "sync" && path.endsWith("downloads"),
  };
  for (const [name, fails] of Object.entries(steps)) {
    await t.test(name, { timeout: 60_000 }, () =>
      withPacks(["forest"], async (lib) => {
        const { ctx } = lib;
        const old = JSON.stringify(sidecarJson({ name: "Forest", description: "Old." }));
        await writeSidecar(lib, "forest.zip", old);
        await scanAndImport(lib);
        const before = await dumpLibrary(ctx);
        await requestExport(ctx);
        await exportUntil(lib, fails);
        const left = await read(lib, "forest");
        const isNew = name === "after it has its name";
        assert.equal(left === old, !isNew);
        assert.equal(parseSidecar(left).pack.description, "Old.");

        // The scan of the next start comes before the export goes on.
        await scan(lib);
        assert.equal((await rowOf(lib, "forest.zip")).sidecar_pending, 0);
        assert.deepEqual((await jobsOf(ctx, "apply-sidecar")).length, 1, "It was the first one.");
        await runJobs(lib);
        const done = await readExport(ctx);
        assert.deepEqual([done?.done, done?.leftOut], [1, []]);
        assert.deepEqual(await namesIn(lib), ["forest.zip", `forest.zip${SUFFIX}`]);
        assert.equal(parseSidecar(await read(lib, "forest")).complete, true);
        await scanAndImport(lib);
        assert.equal((await jobsOf(ctx, "apply-sidecar")).length, 1);
        assert.deepEqual(await dumpLibrary(ctx), before);
      }),
    );
  }
});

test("AC-S17 a full disk leaves the old sidecar whole, and the other packs are written", () =>
  withPacks(["castle", "forest"], async (lib) => {
    const old = JSON.stringify(sidecarJson({ name: "Forest" }));
    await writeSidecar(lib, "forest.zip", old);
    await scanAndImport(lib);
    const { id } = await rowOf(lib, "forest.zip");
    const full = Object.assign(new Error("No space."), { code: "ENOSPC" });
    const hook: FsHook = {
      after: async (call, path) => {
        // A part of the file is there by the time that the disk is full.
        if (call === "writeFile" && path.endsWith(id)) throw full;
      },
    };
    const done = await withFsHook(hook, () => exportAll(lib));
    assert.deepEqual(
      [done.written, done.leftOut.map((pack) => [pack.packName, pack.reason])],
      [1, [["Forest", "The disk is full."]]],
    );
    assert.equal(await read(lib, "forest"), old);
    assert.deepEqual(await namesIn(lib), [
      "castle.zip",
      `castle.zip${SUFFIX}`,
      "forest.zip",
      `forest.zip${SUFFIX}`,
    ]);
    assert.equal((await exportAll(lib)).written, 1, "Once there is room, it is written.");
  }));

test("AC-S17 a sidecar that arrives in the last moment is not replaced, also without hard links", async (t) => {
  for (const hasLinks of [true, false]) {
    await t.test(hasLinks ? "with hard links" : "without", () =>
      withPacks(["forest"], async (lib) => {
        const arrived = JSON.stringify(sidecarJson({ name: "Arrived" }));
        const hook: FsHook = {
          before: async (call) => {
            if (call !== "link") return;
            await writeSidecar(lib, "forest.zip", arrived);
            if (!hasLinks) throw Object.assign(new Error("No links."), { code: "ENOTSUP" });
          },
        };
        const done = await withFsHook(hook, () => exportAll(lib));
        assert.match(done.leftOut[0]?.reason ?? "", /was not applied/);
        assert.equal(await read(lib, "forest"), arrived);
        assert.deepEqual(await namesIn(lib), ["forest.zip", `forest.zip${SUFFIX}`]);
      }),
    );
  }
});

test("AC-S17 a disk without hard links gets its sidecars too", () =>
  withPacks(["forest"], async (lib) => {
    const hook: FsHook = {
      before: async (call) => {
        if (call === "link") throw Object.assign(new Error("No links."), { code: "EPERM" });
      },
    };
    assert.equal((await withFsHook(hook, () => exportAll(lib))).written, 1);
    assert.equal(parseSidecar(await read(lib, "forest")).complete, true);
  }));

test(
  "AC-S25 the hidden file of a killed export goes away, also when its archive was moved",
  {
    timeout: 60_000,
  },
  () =>
    withPacks(["forest"], async (lib) => {
      const { ctx, config } = lib;
      await requestExport(ctx);
      await exportUntil(lib, (call) => call === "link");
      const { id } = await rowOf(lib, "forest.zip");
      const hidden = `.satchel-export-${id}`;
      assert.ok((await namesIn(lib)).includes(hidden));
      await rename(await lib.inDownloads("forest.zip"), await lib.inDownloads("sorted/forest.zip"));
      await scan(lib);
      assert.equal((await rowOf(lib, "sorted/forest.zip")).id, id);
      await runJobs(lib);
      const left = await readdir(config.downloadsDir, { recursive: true });
      assert.deepEqual(left.map((path) => path.replaceAll("\\", "/")).sort(), [
        "sorted",
        "sorted/forest.zip",
        `sorted/forest.zip${SUFFIX}`,
      ]);
    }),
);

test("AC-S37 a sidecar has the state of one moment while the library goes on to change", () =>
  withPacks(["forest"], async (lib) => {
    const { ctx } = lib;
    await growPack(ctx, await packIdOf(lib, "Forest"), 3000);
    let round = 0;
    let isDone = false;
    const change = async (): Promise<void> => {
      while (!isDone) {
        round += 1;
        const text = { description: `Round ${round}.` };
        await inTransaction(ctx, async ({ db }) => {
          await db.updateTable("packs").set(text).execute();
          await db.updateTable("assets").set(text).execute();
        });
        await setImmediate();
      }
    };
    const changing = change();
    const done = await exportAll(lib);
    isDone = true;
    await changing;
    assert.deepEqual([done.written, done.leftOut], [1, []]);
    assert.ok(round > 1, "It changed meanwhile.");
    const { pack, assets = [] } = parseSidecar(await read(lib, "forest"));
    assert.match(pack.description ?? "", /^Round/);
    const texts = new Set(assets?.map((asset) => asset.description));
    assert.deepEqual([...texts], [pack.description]);
  }));

test("AC-S17 a sidecar that arrives while the export is written is not replaced", () =>
  withPacks(["forest"], async (lib) => {
    const arrived = JSON.stringify(sidecarJson({ name: "Arrived" }));
    const hook: FsHook = {
      after: async (call, path) => {
        if (call === "sync" && path.includes(".satchel-export-")) {
          await writeSidecar(lib, "forest.zip", arrived);
        }
      },
    };
    const done = await withFsHook(hook, () => exportAll(lib));
    assert.match(done.leftOut[0]?.reason ?? "", /was not applied/);
    assert.equal(await read(lib, "forest"), arrived);
    await scanAndImport(lib);
    assert.equal((await packRows(lib.ctx))[0]?.name, "Arrived");
  }));

test("AC-S25 applying the sidecar that a killed export wrote lowers nothing", () =>
  withPacks(["forest"], async (lib) => {
    const { ctx } = lib;
    const pack = ctx.db.updateTable("packs").set({ status: "reviewed" });
    await pack.execute();
    await ctx.db.updateTable("assets").set({ status: "reviewed" }).execute();
    await requestExport(ctx);
    await exportUntil(lib, (call, path) => call === "sync" && path.endsWith("downloads"));
    const { id, sidecar_writing } = await rowOf(lib, "forest.zip");
    assert.notEqual(sidecar_writing, null);
    await requestSidecar(ctx, id);
    await runJobs(lib);
    const row = await rowOf(lib, "forest.zip");
    assert.deepEqual(
      [row.sidecar_sha256, row.sidecar_writing, row.sidecar_claims_at],
      [sidecar_writing, null, null],
    );
  }));

test("AC-S26 packs that are asked for during an export are added to it", () =>
  withPacks(["castle", "forest", "cave"], async (lib) => {
    const { ctx } = lib;
    await requestExport(ctx, [await packIdOf(lib, "Castle")]);
    await requestExport(ctx, [await packIdOf(lib, "Castle"), await packIdOf(lib, "Forest")]);
    assert.equal((await jobsOf(ctx, EXPORT_JOB)).length, 1);
    assert.deepEqual(
      (({ finishedAt, done, total }) => [finishedAt, done, total])(
        (await readExport(ctx)) ?? assert.fail(),
      ),
      [null, 0, 2],
    );
    await runJobs(lib);
    assert.deepEqual((await readExport(ctx))?.written, 2);
    assert.ok(!(await namesIn(lib)).includes(`cave.zip${SUFFIX}`));

    const later = await exportAll(lib, [await packIdOf(lib, "Cave")]);
    assert.deepEqual([later.total, later.written], [1, 1], "The next one is an export of its own.");
    await assert.rejects(requestExport(ctx, ["nothing"]), /"nothing" does not exist/);
  }));

test("AC-S26 an archive that arrives is imported before an export of many packs is done", () =>
  withPacks(["a", "b", "c", "d"], async (lib) => {
    const { ctx, config } = lib;
    await requestExport(ctx);
    const order: string[] = [];
    const imports = createImportHandlers(ctx, config);
    // Without any patience it gives way after each pack.
    const backups = createBackupHandlers(ctx, config, { turnMs: 0 });
    const runner = new JobRunner({
      ctx,
      concurrency: 1,
      handlers: {
        ...imports,
        "import-archive": async (payload, start) => {
          await imports["import-archive"](payload, start);
          order.push("import");
        },
        [EXPORT_JOB]: async (payload, start) => {
          if (order.length === 0) {
            await addZip(lib, "late");
            await scan(lib);
          }
          const turn = await backups[EXPORT_JOB](payload, start);
          order.push(`${turn} ${(await readExport(ctx))?.done}`);
        },
      },
      onFatal: (error) => {
        throw error;
      },
    });
    await runner.start();
    await runner.idle();
    await runner.stop();
    assert.deepEqual(order, ["gave way 1", "import", "finished 4"]);
  }));

test("AC-S26 an export that is stopped goes on where it was, and a pack that ends the process each time is left out", () =>
  withPacks(["a", "b", "c"], async (lib) => {
    const { ctx, config } = lib;
    await requestExport(ctx);
    const row = await ctx.db.selectFrom("sidecar_exports").selectAll().executeTakeFirstOrThrow();
    const stop = new AbortController();
    const work = { exportId: row.id, part: row.part };
    const hook: FsHook = {
      after: async (call) => {
        if (call === "link") stop.abort(new Error("Stop."));
      },
    };
    await withFsHook(hook, () =>
      assert.rejects(
        createBackupHandlers(ctx, config)[EXPORT_JOB](work, { attempts: 1, signal: stop.signal }),
        /Stop/,
      ),
    );
    assert.equal((await readExport(ctx))?.done, 1);
    await leaveKilled(lib, EXPORT_JOB, 3);
    await runJobs(lib);
    const done = (await readExport(ctx)) ?? assert.fail();
    assert.deepEqual(
      [done.written, done.leftOut.map((pack) => pack.packName)],
      [2, ["B"]],
      "Only the pack at which it ended is left out.",
    );
    assert.match(done.leftOut[0]?.reason ?? "", /interrupted 3 times/);
  }));

test("an export whose job failed is over, and names the packs that it did not reach", () =>
  withPacks(["a", "b"], async (lib) => {
    const { ctx } = lib;
    await requestExport(ctx);
    const jobs = ctx.db.updateTable("jobs").set({ state: "failed" });
    await jobs.where("type", "=", EXPORT_JOB).execute();
    const done = (await readExport(ctx)) ?? assert.fail();
    assert.notEqual(done.finishedAt, null);
    assert.deepEqual([done.done, done.leftOut.length], [0, 2]);
    assert.equal((await exportAll(lib)).written, 2);
  }));

test("AC-S17 a hidden file of a killed export is removed, also when the pack is left out now", () =>
  withPacks(["forest"], async (lib) => {
    const { id } = await rowOf(lib, "forest.zip");
    const hidden = await lib.inDownloads(`.satchel-export-${id}`);
    await writeFile(hidden, "half of");
    await writeSidecar(lib, "forest.zip", "{ broken");
    await scanAndImport(lib);
    assert.equal((await exportAll(lib)).leftOut.length, 1);
    assert.ok(!(await readdir(dirname(hidden))).some((name) => name.startsWith(".")));
  }));

test(
  "AC-S28 a pack of 50,000 assets that an agent described is exported",
  { timeout: 240_000 },
  () =>
    withPacks(["forest"], async (lib) => {
      const count = 50_000;
      await growPack(lib.ctx, await packIdOf(lib, "Forest"), count);
      const done = await exportAll(lib);
      assert.deepEqual([done.written, done.leftOut], [1, []]);
      const text = await read(lib, "forest");
      assert.ok(text.length < MAX_SIDECAR_BYTES, `It has ${text.length} bytes.`);
      const { assets = [], origins } = parseSidecar(text);
      assert.equal(assets?.length, count + 2);
      const last = assets?.find((asset) => asset.name === `Wall ${count - 1}`);
      const said = origins?.[last?.field_provenance?.description ?? -1];
      assert.deepEqual([said?.actor, said?.set_at], ["indexer", "2026-01-01T13:53:19.000Z"]);
    }),
);
