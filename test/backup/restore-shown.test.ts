import assert from "node:assert/strict";
import { readdir, rm } from "node:fs/promises";
import { test } from "node:test";

import { sql } from "kysely";

import { createBackupHandlers } from "../../src/backup/jobs.ts";
import { foretellRestore, requestRestore, restorePack } from "../../src/backup/restore.ts";
import { type Context, withActor } from "../../src/context.ts";
import { listFailedRestores } from "../../src/query/activity.ts";
import { writeFields } from "../../src/query/fields.ts";
import { listInbox } from "../../src/query/inbox.ts";
import { getLicense } from "../../src/query/license-admin.ts";
import { RESTORE_JOB } from "../../src/query/sidecars.ts";
import { writeZip } from "../support/archives.ts";
import { exportAll, readSidecars, shown } from "../support/backups.ts";
import { dumpEverything } from "../support/full-dump.ts";
import { mergeShown, splitShown } from "../support/grouping.ts";
import {
  type ImportLibrary,
  leaveKilled,
  packRows,
  runJobs,
  scanAndImport,
  withImportLibrary,
} from "../support/importing.ts";
import { confirmShown, editShown, licenseIdOf, propose } from "../support/licenses.ts";
import { withQueryHook } from "../support/query-hook.ts";
import { sidecarJson, writeSidecar } from "../support/sidecars.ts";

async function withPacks(
  names: readonly string[],
  run: (lib: ImportLibrary, ids: readonly string[]) => Promise<void>,
): Promise<void> {
  await withImportLibrary(async (lib) => {
    for (const name of names) {
      const files = ["a", "b", "c"].map((file) => [`${file}-${name}.dat`, `${file} ${name}`]);
      await writeZip(await lib.inDownloads(`${name}.zip`), Object.fromEntries(files));
    }
    await scanAndImport(lib);
    const packs = new Map((await packRows(lib.ctx)).map((pack) => [pack.name.toLowerCase(), pack]));
    await run(
      lib,
      names.map((name) => packs.get(name)?.id ?? assert.fail(name)),
    );
  });
}

/** Everything that is in the database and beside it, also the events, the jobs and the index. */
async function takeEverything({ ctx, config }: ImportLibrary): Promise<unknown> {
  const { rows } = await sql<{ name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name
  `.execute(ctx.db);
  const tables = [];
  for (const { name } of rows) {
    tables.push([name, (await sql`SELECT * FROM ${sql.table(name)}`.execute(ctx.db)).rows]);
  }
  return { tables, disk: (await readdir(config.libraryRoot, { recursive: true })).sort() };
}

const foretell = ({ ctx, config }: ImportLibrary, packId: string) =>
  foretellRestore(ctx, config, packId);

async function statesOf({ db }: Context, packId: string) {
  return db
    .selectFrom("packs")
    .leftJoin("licenses", "licenses.id", "packs.license_id")
    .select(["licenses.slug", "packs.license_state as state"])
    .where("packs.id", "=", packId)
    .executeTakeFirstOrThrow();
}

const assetIdAt = async ({ db }: Context, path: string): Promise<string> => {
  const file = await db
    .selectFrom("files")
    .select("asset_id")
    .where("rel_path", "=", path)
    .executeTakeFirstOrThrow();
  return file.asset_id ?? assert.fail(path);
};

test("AC-S19 what would change is listed with what a person decided first, and changes nothing", () =>
  withPacks(["forest"], async (lib, [id = ""]) => {
    const { ctx } = lib;
    await writeFields(ctx, "pack", id, { description: "Written first." });
    const a = await assetIdAt(ctx, "a-forest.dat");
    await mergeShown(ctx, a, [await assetIdAt(ctx, "b-forest.dat")]);
    await exportAll(lib);

    await writeFields(ctx, "pack", id, { description: "Written later." });
    await writeFields(withActor(ctx, { source: "agent", name: "indexer" }), "pack", id, {
      vendor: "A vendor",
    });
    const b = await splitShown(ctx, a, ["b-forest.dat"], "Part");
    const before = await takeEverything(lib);
    const { changes, personal, moreChanges, problem, otherPacks } = await foretell(lib, id);
    assert.deepEqual(await takeEverything(lib), before);

    const told = changes.map(({ subject, field, from, to, isPersonal, isRecord }) => {
      const about = subject.id === id ? "pack" : subject.id === b ? "part" : subject.name;
      return [about, field, from, to, isPersonal, isRecord];
    });
    assert.deepEqual(told.slice(0, 3), [
      ["pack", "description", "Written later.", "Written first.", true, false],
      ["A Forest", "files", null, "b-forest.dat", true, false],
      ["part", "files", "b-forest.dat", null, true, false],
    ]);
    assert.ok(
      told.some((row) => row.join() === ["pack", "vendor", "A vendor", null, false, false].join()),
    );
    assert.equal(personal, changes.filter((change) => change.isPersonal).length);
    assert.deepEqual([moreChanges, problem, otherPacks], [0, null, 0]);
  }));

test("AC-S19 AC-S22 AC-R8 after a restore nothing is left to change, and its notice is gone", () =>
  withPacks(["forest", "castle"], async (lib, [forest = "", castle = ""]) => {
    const { ctx, config } = lib;
    const claims = sidecarJson({ name: "Forest", status: "reviewed", vendor: "Vendor" }, [], {
      provenance: { source: "human", actor: "earlier" },
    });
    await writeSidecar(lib, "forest.zip", claims);
    await scanAndImport(lib);
    const isListed = async () =>
      (await listInbox(ctx)).some((item) => item.type === "sidecar-claims");
    assert.equal(await isListed(), true);
    const revisions = async () =>
      new Map(
        (await ctx.db.selectFrom("packs").select(["id", "revision"]).execute()).map((pack) => [
          pack.id,
          pack.revision,
        ]),
      );
    const shownBefore = await revisions();
    const before = await dumpEverything(ctx);
    const foretold = await foretell(lib, forest);
    assert.ok(foretold.changes.some(({ field, to }) => field === "status" && to === "reviewed"));
    assert.deepEqual(await requestRestore(ctx, config, [shown(foretold)]), {
      queued: 1,
      changed: [],
    });
    await runJobs(lib);
    assert.equal(await isListed(), false);
    // A review of what was shown before would accept something else now (AC-R8).
    const shownAfter = await revisions();
    assert.notEqual(shownAfter.get(forest), shownBefore.get(forest));
    assert.equal(shownAfter.get(castle), shownBefore.get(castle));
    assert.deepEqual((await foretell(lib, forest)).changes, []);
    const { provenance = [], packs = [] } = await dumpEverything(ctx);
    assert.ok(provenance.some((row) => /"vendor","source":"human","actor":"earlier"/.test(row)));
    const aboutCastle = (rows: readonly string[]) => rows.filter((row) => row.includes("castle"));
    assert.deepEqual(aboutCastle(packs), aboutCastle(before.packs ?? []));
    assert.match((await foretell(lib, castle)).problem ?? "", /no sidecar/);
  }));

test("AC-S20 a pack that cannot be restored says why", () =>
  withPacks(["bare", "broken", "gone"], async (lib, [bare = "", broken = "", gone = ""]) => {
    await writeSidecar(lib, "broken.zip", "{ broken");
    await writeSidecar(lib, "gone.zip", sidecarJson());
    await rm(await lib.inDownloads("gone.zip"));
    assert.match((await foretell(lib, bare)).problem ?? "", /There is no sidecar/);
    assert.match((await foretell(lib, broken)).problem ?? "", /not valid JSON/);
    assert.match((await foretell(lib, gone)).problem ?? "", /not in the downloads folder/);
    const { sidecar, revision, changes } = await foretell(lib, broken);
    assert.deepEqual([sidecar, revision, changes], [null, null, []]);
    await assert.rejects(foretell(lib, "nothing"), /"nothing" does not exist/);
  }));

test("AC-S20 what changed since it was shown is named and left, and the others are restored", () => {
  const names = ["value", "sidecar", "state", "group", "fine"];
  return withPacks(names, async (lib, ids) => {
    const { ctx, config } = lib;
    const mit = await licenseIdOf(ctx, "mit");
    const [value = "", , state = ""] = ids;
    for (const id of ids) await propose(ctx, id, mit);
    await exportAll(lib);
    for (const id of ids) await writeFields(ctx, "pack", id, { description: "Later." });
    const requests = [];
    for (const id of ids) requests.push(shown(await foretell(lib, id)));

    await writeFields(ctx, "pack", value, { vendor: "Somebody" });
    const sidecars = await readSidecars(lib);
    const changed = { ...JSON.parse(sidecars["sidecar.zip.satchel.json"] ?? ""), complete: false };
    await writeSidecar(lib, "sidecar.zip", changed);
    // The sidecar says that it is proposed, so this confirmation would be lost without a word.
    await confirmShown(ctx, mit, [state]);
    await mergeShown(ctx, await assetIdAt(ctx, "a-group.dat"), [
      await assetIdAt(ctx, "b-group.dat"),
    ]);

    const before = await dumpEverything(ctx);
    const answer = await requestRestore(ctx, config, requests);
    assert.deepEqual(
      [answer.queued, answer.changed.map((pack) => pack.packName)],
      [1, ["Value", "Sidecar", "State", "Group"]],
    );
    await runJobs(lib);
    const after = await dumpEverything(ctx);
    assert.equal((await statesOf(ctx, state)).state, "confirmed");
    const others = (rows: readonly string[] = []) =>
      rows.filter((row) => !row.includes("pack fine.zip"));
    for (const [table, rows] of Object.entries(before)) {
      assert.deepEqual(others(after[table]), others(rows), table);
    }
    assert.equal((await packRows(ctx)).filter((pack) => pack.description === "Later.").length, 4);
  });
});

test("AC-S20 a pack that changes while its restore waits is left, and the activity says why", () =>
  withPacks(["forest", "castle"], async (lib, ids) => {
    const { ctx, config } = lib;
    await exportAll(lib);
    for (const id of ids) await writeFields(ctx, "pack", id, { description: "Later." });
    const requests = [];
    for (const id of ids) requests.push(shown(await foretell(lib, id)));
    assert.equal((await requestRestore(ctx, config, requests)).queued, 2);
    const [forest = ""] = ids;
    await writeFields(ctx, "pack", forest, { description: "Even later." });
    await runJobs(lib);
    const texts = (await packRows(ctx)).map((pack) => [pack.name, pack.description]).sort();
    assert.deepEqual(texts, [
      ["Castle", null],
      ["Forest", "Even later."],
    ]);
    const failed = await listFailedRestores(ctx, 10);
    assert.deepEqual(
      failed.map(({ packName, error }) => [packName, error]),
      [
        [
          "Forest",
          "The pack or its sidecar changed after the restore was shown. Look at it again.",
        ],
      ],
    );
    await requestRestore(ctx, config, [shown(await foretell(lib, forest))]);
    await runJobs(lib);
    assert.deepEqual(await listFailedRestores(ctx, 10), []);
  }));

test("AC-S20 a state that nobody gave by hand counts too, and one that was lowered does not", () =>
  withPacks(["forest"], async (lib, [id = ""]) => {
    const { ctx, config } = lib;
    const set = (state: string) =>
      ctx.db.updateTable("packs").set({ license_state: state }).where("id", "=", id).execute();
    await propose(ctx, id, await licenseIdOf(ctx, "mit"));
    await exportAll(lib);
    const isTaken = async (shownAs: string, now: string): Promise<boolean> => {
      await set(shownAs);
      const request = shown(await foretell(lib, id));
      await set(now);
      return (await requestRestore(ctx, config, [request])).queued === 1;
    };
    assert.equal(await isTaken("proposed", "confirmed"), false);
    assert.equal(await isTaken("proposed", "unknown"), false);
    assert.equal(await isTaken("confirmed", "unknown"), false);
    // The restore of another pack with other terms does this (AC-S30).
    assert.equal(await isTaken("confirmed", "proposed"), true);
  }));

const HOUSE = {
  name: "House License",
  terms: { commercial_use: { value: "yes" }, ai_training: { value: "yes", note: "As told." } },
};

test("AC-S21 other terms take the confirmation from every other pack, and they are in the Inbox", () =>
  withPacks(["forest", "castle"], async (lib, [forest = "", castle = ""]) => {
    const { ctx, config } = lib;
    for (const name of ["forest", "castle"]) {
      await writeSidecar(lib, `${name}.zip`, sidecarJson({ name, license: HOUSE }));
    }
    await scanAndImport(lib);
    const house = await licenseIdOf(ctx, "house-license");
    await confirmShown(ctx, house, [forest, castle]);
    await exportAll(lib, [forest]);
    await editShown(ctx, house, { ai_training: { value: "no" } });
    await confirmShown(ctx, house, [castle]);

    const foretold = await foretell(lib, forest);
    assert.equal(foretold.otherPacks, 1);
    const term = foretold.changes.find(({ field }) => field === "ai_training");
    assert.deepEqual([term?.from, term?.to, term?.isPersonal], ["no", "yes", true]);
    await requestRestore(ctx, config, [shown(foretold)]);
    await runJobs(lib);
    // The sidecar has the terms that were confirmed for this pack, and nobody saw them for the other.
    assert.deepEqual(await statesOf(ctx, forest), { slug: "house-license", state: "confirmed" });
    assert.deepEqual(await statesOf(ctx, castle), { slug: "house-license", state: "proposed" });
    const item = (await listInbox(ctx)).find(({ type }) => type === "confirm-license");
    assert.deepEqual(item?.type === "confirm-license" && item.onlyPack, "castle");
    const { rows } = await sql`
      SELECT DISTINCT license_state AS state FROM asset_search WHERE pack_id = ${castle}
    `.execute(ctx.db);
    assert.deepEqual(rows, [{ state: "proposed" }]);
  }));

test("AC-S21 a confirmation for terms that the license does not have is not taken over", () =>
  withPacks(["forest"], async (lib, [forest = ""]) => {
    const { ctx, config } = lib;
    const license = { ...HOUSE, state: "confirmed" };
    await writeSidecar(lib, "forest.zip", sidecarJson({ name: "Forest", license }));
    await scanAndImport(lib);
    // The sidecar does not give this term, so the person who confirmed did not see it.
    const house = await licenseIdOf(ctx, "house-license");
    await editShown(ctx, house, { modification: { value: "no" } });
    await requestRestore(ctx, config, [shown(await foretell(lib, forest))]);
    await runJobs(lib);
    assert.equal((await statesOf(ctx, forest)).state, "proposed");
    const { terms } = await getLicense(ctx, house);
    assert.equal(terms.find(({ key }) => key === "modification")?.value, "no");
  }));

test("AC-S21 a curated license keeps its terms, and two packs share one local copy", () =>
  withPacks(["forest", "castle"], async (lib, ids) => {
    const { ctx, config } = lib;
    const mit = await licenseIdOf(ctx, "mit");
    const termsOf = async (id: string) => (await getLicense(ctx, id)).terms;
    const before = await termsOf(mit);
    const license = {
      slug: "mit",
      name: "MIT License",
      state: "confirmed",
      terms: Object.fromEntries(
        before.map(({ key, value, note, sourceText }) => [
          key,
          key === "ai_training" ? { value: "no" } : { value, note, source_quote: sourceText },
        ]),
      ),
    };
    for (const name of ["forest", "castle"]) {
      await writeSidecar(lib, `${name}.zip`, sidecarJson({ name, license }));
    }
    await scanAndImport(lib);
    const requests = [];
    for (const id of ids) requests.push(shown(await foretell(lib, id)));
    await requestRestore(ctx, config, requests);
    await runJobs(lib);
    assert.deepEqual(await termsOf(mit), before);
    for (const id of ids) {
      const { slug, state } = await statesOf(ctx, id);
      assert.deepEqual([slug, state], ["mit-license-local-copy", "confirmed"]);
    }
    const own = await termsOf(await licenseIdOf(ctx, "mit-license-local-copy"));
    assert.equal(own.find(({ key }) => key === "ai_training")?.value, "no");
  }));

/** Packs that had a license confirmed, whose terms were edited and confirmed for them again. */
async function withSharedLicense(
  run: (lib: ImportLibrary, ids: readonly string[], house: string) => Promise<void>,
): Promise<void> {
  const names = ["forest", "castle", "cave"];
  await withPacks(names, async (lib, ids) => {
    const { ctx } = lib;
    for (const name of names) {
      await writeSidecar(lib, `${name}.zip`, sidecarJson({ name, license: HOUSE }));
    }
    await scanAndImport(lib);
    const house = await licenseIdOf(ctx, "house-license");
    await confirmShown(ctx, house, ids);
    await exportAll(lib);
    await editShown(ctx, house, { ai_training: { value: "no" } });
    await confirmShown(ctx, house, ids);
    await run(lib, ids, house);
  });
}

test("AC-S30 packs with one license are restored together, although the first changes it", () =>
  withSharedLicense(async (lib, ids) => {
    const { ctx, config } = lib;
    const requests = [];
    for (const id of ids) requests.push(shown(await foretell(lib, id)));
    assert.equal((await requestRestore(ctx, config, requests)).queued, 3);
    await runJobs(lib);
    assert.deepEqual(await listFailedRestores(ctx, 10), []);
    for (const id of ids) {
      assert.equal((await statesOf(ctx, id)).state, "confirmed");
      assert.deepEqual((await foretell(lib, id)).changes, []);
    }
  }));

test("AC-S30 a license that somebody else changed since it was shown stops the restore", () =>
  withSharedLicense(async (lib, ids, house) => {
    const { ctx, config } = lib;
    const requests = [];
    for (const id of ids) requests.push(shown(await foretell(lib, id)));
    await editShown(ctx, house, { modification: { value: "no" } });
    const answer = await requestRestore(ctx, config, requests);
    assert.deepEqual([answer.queued, answer.changed.length], [0, 3]);
    const { terms } = await getLicense(ctx, house);
    assert.equal(terms.find(({ key }) => key === "modification")?.value, "no");
  }));

test("AC-S30 a pack that the request left as changed is not one that is restored with it", () =>
  withSharedLicense(async (lib, ids, house) => {
    const { ctx, config } = lib;
    const [forest = "", castle = ""] = ids;
    await ctx.db.updateTable("packs").set({ license_state: "proposed" }).execute();
    const requests = [];
    for (const id of [forest, castle]) requests.push(shown(await foretell(lib, id)));
    await writeFields(ctx, "pack", castle, { description: "Later." });
    const answer = await requestRestore(ctx, config, requests);
    assert.deepEqual([answer.queued, answer.changed.length], [1, 1]);
    // The restore of the first one would take this away, and nobody was shown that.
    await confirmShown(ctx, house, [castle]);
    await runJobs(lib);
    assert.equal((await statesOf(ctx, castle)).state, "confirmed");
    assert.equal((await listFailedRestores(ctx, 10)).length, 1);
  }));

test("AC-S39 a restore that was done before its process ended is done", () =>
  withPacks(["forest"], async (lib, [id = ""]) => {
    const { ctx, config } = lib;
    await writeFields(ctx, "pack", id, { description: "Written first." });
    await exportAll(lib);
    await writeFields(ctx, "pack", id, { description: "Written later." });
    const restoreAndDie = async () => {
      await requestRestore(ctx, config, [shown(await foretell(lib, id))]);
      const job = await ctx.db
        .selectFrom("jobs")
        .select("payload")
        .where("type", "=", RESTORE_JOB)
        .where("state", "=", "queued")
        .executeTakeFirstOrThrow();
      await createBackupHandlers(ctx, config)[RESTORE_JOB](JSON.parse(job.payload ?? ""), {
        attempts: 1,
      });
      await leaveKilled(lib, RESTORE_JOB, 1);
    };
    await restoreAndDie();
    await runJobs(lib);
    assert.deepEqual(await listFailedRestores(ctx, 10), []);
    assert.deepEqual((await foretell(lib, id)).changes, []);

    // What a person changed after it is not done over, and not called done either.
    await writeFields(ctx, "pack", id, { description: "Written later." });
    await restoreAndDie();
    await writeFields(ctx, "pack", id, { description: "Last." });
    await runJobs(lib);
    assert.equal((await packRows(ctx))[0]?.description, "Last.");
    assert.equal((await listFailedRestores(ctx, 10)).length, 1);
  }));

test("AC-S19 a restore that ends anywhere changes nothing, and goes on after the next start", () =>
  withSharedLicense(async (lib, [forest = ""]) => {
    const { ctx, config } = lib;
    const a = await assetIdAt(ctx, "a-forest.dat");
    await mergeShown(ctx, a, [await assetIdAt(ctx, "b-forest.dat")]);
    const request = { ...shown(await foretell(lib, forest)), together: [] };
    const before = await takeEverything(lib);
    let statements = 0;
    const count = withQueryHook(ctx, {
      before: () => {
        statements += 1;
      },
    });
    await foretellRestore(count, config, forest);
    assert.ok(statements > 20);
    for (let failing = 1; failing < statements; failing += 3) {
      let at = 0;
      const dying = withQueryHook(ctx, {
        before: () => {
          at += 1;
          if (at === failing) throw new Error("The process ended here.");
        },
      });
      await assert.rejects(restorePack(dying, config, request, "owner"), /ended here/);
    }
    assert.deepEqual(await takeEverything(lib), before);

    await requestRestore(ctx, config, [request]);
    await leaveKilled(lib, RESTORE_JOB, 1);
    await runJobs(lib);
    assert.deepEqual((await foretell(lib, forest)).changes, []);

    await writeFields(ctx, "pack", forest, { description: "Later." });
    await requestRestore(ctx, config, [shown(await foretell(lib, forest))]);
    await leaveKilled(lib, RESTORE_JOB, 3);
    await runJobs(lib);
    assert.match((await listFailedRestores(ctx, 10))[0]?.error ?? "", /interrupted 3 times/);
  }));
