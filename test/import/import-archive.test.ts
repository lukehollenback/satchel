import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";

import { hashFolder } from "../../src/archive/hash.ts";
import { type Config, loadConfig } from "../../src/config.ts";
import { auditStamp, type Context } from "../../src/context.ts";
import { createContext, openDatabase } from "../../src/db/database.ts";
import {
  createImportHandlers,
  type ImportReport,
  importArchive,
  releaseHeldArchive,
} from "../../src/import/import-archive.ts";
import { takeSnapshot } from "../../src/import/snapshot.ts";
import {
  getImportTarget,
  holdArchive,
  markArchiveFailed,
  retryFailedArchive,
} from "../../src/query/archives.ts";
import { claimNextJob, requeueInterruptedJobs } from "../../src/query/jobs.ts";
import { refreshPackStatus } from "../../src/query/packs.ts";
import { allowReading, CAN_DENY_READING, denyReading } from "../support/access.ts";
import { markZipEncrypted, rawZip, writeZip, type ZipEntries } from "../support/archives.ts";
import { type FsCall, withFsHook } from "../support/fs-hook.ts";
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
  writeTree,
} from "../support/importing.ts";
import { TEST_PERSON } from "../support/library.ts";
import { makeGlb, makePng, makeWav } from "../support/media.ts";
import { withQueryHook, writtenTable } from "../support/query-hook.ts";
import { sidecarJson, writeSidecar } from "../support/sidecars.ts";
import { withSlashes } from "../support/workspace.ts";

async function addZip(lib: ImportLibrary, path: string, entries: ZipEntries): Promise<void> {
  await writeZip(await lib.inDownloads(path), entries);
}

/** The state and error of each archive, by path. */
async function outcomes(ctx: Context): Promise<Record<string, string>> {
  const rows = await archiveRows(ctx);
  return Object.fromEntries(
    rows.map((row) => [row.path, row.error === null ? row.state : `${row.state}: ${row.error}`]),
  );
}

async function archiveAt(ctx: Context, path: string) {
  const row = (await archiveRows(ctx)).find((archive) => archive.path === path);
  assert.ok(row, `No archive at ${path}.`);
  return row;
}

const numbered = (count: number, data: (n: number) => string): ZipEntries =>
  Object.fromEntries(Array.from({ length: count }, (_, n) => [`art/${n}.dat`, data(n)]));

test("AC-I1 an archive becomes a folder, one pack, files, groups and a report", () =>
  withImportLibrary(async (lib) => {
    const frame = (n: number) => makePng(8, 8, `rgb(${n}, 0, 0)`);
    await addZip(lib, "Forest_Life.zip", {
      "Forest/Deer/walk_1.png": await frame(1),
      "Forest/Deer/walk_2.png": await frame(2),
      "Forest/Deer/walk_3.png": await frame(3),
      "Forest/Models/tree.glb": makeGlb({ images: [{ uri: "../Maps/bark.png" }] }),
      "Forest/Maps/bark.png": await frame(4),
      "Forest/oak_64x64.png": await frame(5),
      "Forest/wind.wav": makeWav(1),
      "Forest/readme.txt": "Hello.",
    });
    await scanAndImport(lib);

    const [pack] = await packRows(lib.ctx);
    assert.equal(pack?.root_path, "unsorted/forest-life");
    assert.equal(pack?.status, "imported");
    const paths = [
      "Deer/walk_1.png",
      "Deer/walk_2.png",
      "Deer/walk_3.png",
      "Maps/bark.png",
      "Models/tree.glb",
      "oak_64x64.png",
      "readme.txt",
      "wind.wav",
    ];
    assert.deepEqual(await filesUnder(lib.inLibrary("unsorted/forest-life")), paths);
    const files = await fileRows(lib.ctx);
    assert.deepEqual(
      files.map((row) => row.rel_path),
      paths,
    );
    assert.deepEqual(
      files.slice(0, 3).map((row) => row.frame_index),
      [0, 1, 2],
    );
    assert.equal(files.find((row) => row.rel_path === "wind.wav")?.duration_ms, 1000);

    const assets = await assetRows(lib.ctx);
    assert.deepEqual(
      assets.map((row) => [row.name, row.kind, row.status]),
      [
        ["Deer Walk", "animation", "imported"],
        ["Oak", "sprite", "imported"],
        ["Readme", "other", "ignored"],
        ["Tree", "model", "imported"],
        ["Wind", "audio_sfx", "imported"],
      ],
    );
    const tree = assets.find((row) => row.name === "Tree");
    assert.deepEqual(
      files.filter((row) => row.asset_id === tree?.id).map((row) => row.rel_path),
      ["Maps/bark.png", "Models/tree.glb"],
    );
    assert.equal(
      files.find((row) => row.id === tree?.primary_file_id)?.rel_path,
      "Models/tree.glb",
    );

    const archive = await archiveAt(lib.ctx, "Forest_Life.zip");
    assert.deepEqual(JSON.parse(archive.report ?? ""), {
      files: 8,
      assets: 4,
      animations: 1,
      ignored: 1,
      warnings: [],
      omittedWarnings: 0,
      sidecar: null,
    });
    assert.deepEqual(await filesUnder(lib.inLibrary(".satchel-tmp")), []);
  }));

test("names, kinds and statuses carry importer provenance, whoever started the import", () =>
  withImportLibrary(async (lib) => {
    await addZip(lib, "pack.zip", { "oak.png": await makePng(8, 8) });
    await scanAndImport(lib);
    const [asset] = await assetRows(lib.ctx);
    const rows = await lib.ctx.db
      .selectFrom("provenance")
      .select(["entity", "field", "source", "entity_id"])
      .orderBy("entity")
      .orderBy("field")
      .execute();
    assert.deepEqual(
      rows.map((row) => `${row.entity} ${row.field} ${row.source}`),
      ["asset kind importer", "asset name importer", "asset status importer", "pack name importer"],
    );
    assert.equal(rows[0]?.entity_id, asset?.id);
    assert.equal(asset?.created_by, "importer:import");
  }));

test("a folder pack is copied, and the original is left alone", () =>
  withImportLibrary(async (lib) => {
    const folder = await lib.inDownloads("Loose Art");
    await writeTree(folder, { "oak.png": await makePng(8, 8), "sub/elm.png": await makePng(9, 9) });
    await scanAndImport(lib);
    assert.deepEqual(await outcomes(lib.ctx), { "Loose Art": "imported" });
    const expected = ["oak.png", "sub/elm.png"];
    assert.deepEqual(await filesUnder(lib.inLibrary("unsorted/loose-art")), expected);
    assert.deepEqual(await filesUnder(folder), expected);
  }));

test("AC-I2 a new version of an imported archive waits for a person, who imports or ignores it", () =>
  withImportLibrary(async (lib) => {
    await addZip(lib, "forest_v1.zip", { "a.dat": "a" });
    await scanAndImport(lib);
    await addZip(lib, "forest_v2.zip", { "b.dat": "b" });
    await addZip(lib, "more/Forest.zip", { "c.dat": "c" });
    await scanAndImport(lib);
    assert.deepEqual(await outcomes(lib.ctx), {
      "forest_v1.zip": "imported",
      "forest_v2.zip": "held",
      "more/Forest.zip": "held",
    });
    const original = await archiveAt(lib.ctx, "forest_v1.zip");
    const second = await archiveAt(lib.ctx, "forest_v2.zip");
    const third = await archiveAt(lib.ctx, "more/Forest.zip");
    assert.equal(second.possible_update_of, original.pack_id);
    assert.deepEqual(await filesUnder(lib.inLibrary("unsorted")), ["forest-v-1/a.dat"]);

    await releaseHeldArchive(lib.ctx, second.id, "import");
    await releaseHeldArchive(lib.ctx, third.id, "ignore");
    await runJobs(lib);
    assert.deepEqual(await outcomes(lib.ctx), {
      "forest_v1.zip": "imported",
      "forest_v2.zip": "imported",
      "more/Forest.zip": "ignored",
    });
    assert.equal(
      (await archiveAt(lib.ctx, "forest_v2.zip")).possible_update_of,
      original.pack_id,
      "it stays flagged",
    );
    const ignored = (await packRows(lib.ctx)).find((pack) => pack.id === third.pack_id);
    assert.equal(ignored?.status, "ignored");
    await assert.rejects(releaseHeldArchive(lib.ctx, second.id, "import"), /not held/);

    const rescan = await scanAndImport(lib);
    assert.deepEqual([rescan.queued, rescan.known], [0, 3]);
  }));

test("AC-I2 an archive that shares most files with a pack is held, whatever its name", () =>
  withImportLibrary(async (lib) => {
    const same = (n: number) => "x".repeat(n + 1);
    await addZip(lib, "castle.zip", numbered(10, same));
    await scanAndImport(lib);
    await addZip(lib, "fortress.zip", numbered(8, same));
    await addZip(
      lib,
      "village.zip",
      numbered(10, (n) => (n < 5 ? same(n) : "other size".repeat(9))),
    );
    // All of its files are in the first pack, but they are only a small part of that pack.
    await addZip(lib, "hut.zip", numbered(3, same));
    await scanAndImport(lib);
    assert.deepEqual(await outcomes(lib.ctx), {
      "castle.zip": "imported",
      "fortress.zip": "held",
      "hut.zip": "imported",
      "village.zip": "imported",
    });
    assert.equal((await filesUnder(lib.inLibrary("unsorted/fortress"))).length, 0);
  }));

test("AC-U12 a held archive remembers how many of its files the pack has, until it is settled", () =>
  withImportLibrary(async (lib) => {
    const numbersOf = async (path: string) => {
      const { state, held_same_files, held_files } = await archiveAt(lib.ctx, path);
      return [state, held_same_files, held_files];
    };
    await addZip(lib, "forest_v1.zip", { "a.dat": "a", "b.dat": "bb", "c.dat": "ccc" });
    await addZip(lib, "castle.zip", numbered(10, String));
    await scanAndImport(lib);
    assert.deepEqual(await numbersOf("forest_v1.zip"), ["imported", null, null]);

    // The name alone matches here, and the contents in the second one.
    await addZip(lib, "forest_v2.zip", { "a.dat": "a", "b.dat": "other", "d.dat": "d" });
    await addZip(lib, "fortress.zip", { ...numbered(9, String), "art/new.dat": "new" });
    await writeTree(await lib.inDownloads("forest_v3"), { "b.dat": "bb", "c.dat": "ccc" });
    await scanAndImport(lib);
    assert.deepEqual(await numbersOf("forest_v2.zip"), ["held", 1, 3]);
    assert.deepEqual(await numbersOf("fortress.zip"), ["held", 9, 10]);
    assert.deepEqual(await numbersOf("forest_v3"), ["held", 2, 2]);

    await releaseHeldArchive(lib.ctx, (await archiveAt(lib.ctx, "fortress.zip")).id, "import");
    await releaseHeldArchive(lib.ctx, (await archiveAt(lib.ctx, "forest_v2.zip")).id, "ignore");
    await addZip(lib, "forest_v3.zip", { "z.dat": "z" });
    await scanAndImport(lib);
    assert.deepEqual(await numbersOf("fortress.zip"), ["imported", null, null]);
    assert.deepEqual(await numbersOf("forest_v2.zip"), ["ignored", null, null]);
    assert.deepEqual(await numbersOf("forest_v3.zip"), ["held", 0, 1]);

    await addZip(lib, "forest_v3.zip", { "a.dat": "a", "z.dat": "other" });
    await scan(lib);
    assert.deepEqual(await numbersOf("forest_v3.zip"), ["queued", null, null]);
  }));

for (const { by, first, second, files } of [
  // Only the names match here, and only the files in the second one.
  { by: "name", first: "castle_v1", second: "castle_v2", files: { "x.dat": "x", "y.dat": "yy" } },
  { by: "content", first: "castle", second: "fortress", files: { "a.dat": "a", "b.dat": "bb" } },
]) {
  test(`AC-I31 a folder that matches by ${by} and was renamed inside after its scan is not held under its old hash`, () =>
    withImportLibrary(async (lib) => {
      await writeTree(await lib.inDownloads(first), { "a.dat": "a", "b.dat": "bb" });
      await scanAndImport(lib);
      const content = { ...files, "own.dat": "own" };
      const folder = await lib.inDownloads(second);
      await writeTree(folder, content);
      await scan(lib);
      const scanned = await archiveAt(lib.ctx, second);
      // Size, count and times all stay the same. Only the hash can tell.
      await rename(join(folder, "own.dat"), join(folder, "new.dat"));
      await runJobs(lib);
      const failed = await archiveAt(lib.ctx, second);
      assert.deepEqual([failed.state, failed.failure], ["failed", "source_changed"]);

      await scanAndImport(lib);
      const held = await archiveAt(lib.ctx, second);
      assert.deepEqual([held.id, held.state], [scanned.id, "held"]);
      assert.equal(held.sha256, (await hashFolder(folder)).sha256);
      await releaseHeldArchive(lib.ctx, held.id, "ignore");

      // The content that was scanned first is nobody's now, so it is a pack of its own.
      await writeTree(await lib.inDownloads("tower"), content);
      await scanAndImport(lib);
      const tower = await archiveAt(lib.ctx, "tower");
      assert.equal(tower.sha256, scanned.sha256);
      if (tower.state === "held") {
        await releaseHeldArchive(lib.ctx, tower.id, "import");
        await runJobs(lib);
      }
      assert.equal((await archiveAt(lib.ctx, "tower")).state, "imported");
    }));
}

test("AC-I2 overlap is found inside nested archives and folder packs too", () =>
  withImportLibrary(async (lib) => {
    const inner = join(lib.config.libraryRoot, "inner.zip");
    await writeZip(inner, { "a.dat": "a", "b.dat": "bb" });
    const nested = await readFile(inner);
    await addZip(lib, "one.zip", { "extra.dat": "ccc", "inner.zip": nested });
    await scanAndImport(lib);
    await addZip(lib, "two.zip", { "extra.dat": "dddd", "inner.zip": nested });
    await writeTree(await lib.inDownloads("three"), {
      "extra.dat": "ccc",
      "inner/a.dat": "a",
      "inner/b.dat": "bb",
    });
    await scanAndImport(lib);
    assert.deepEqual(await outcomes(lib.ctx), {
      "one.zip": "imported",
      three: "held",
      "two.zip": "held",
    });
    assert.deepEqual(await filesUnder(lib.inLibrary(".satchel-tmp")), []);
    assert.deepEqual(await filesUnder(lib.inLibrary("unsorted")), [
      "one/extra.dat",
      "one/inner/a.dat",
      "one/inner/b.dat",
    ]);
  }));

test("AC-I2 two versions imported at the same time still leave one waiting", () =>
  withImportLibrary(async (lib) => {
    await addZip(lib, "a/forest.zip", { "a.dat": "a" });
    await addZip(lib, "b/forest.zip", { "b.dat": "b" });
    await scanAndImport(lib);
    assert.deepEqual(Object.values(await outcomes(lib.ctx)).sort(), ["held", "imported"]);
    assert.equal((await filesUnder(lib.inLibrary("unsorted"))).length, 1);
  }));

test("AC-I2 an archive with its own sidecar is imported without waiting, and still flagged", () =>
  withImportLibrary(async (lib) => {
    await addZip(lib, "forest.zip", { "a.dat": "a" });
    await scanAndImport(lib);
    await addZip(lib, "new/forest.zip", { "b.dat": "b" });
    await writeSidecar(lib, "new/forest.zip", sidecarJson());
    await scanAndImport(lib);
    const second = await archiveAt(lib.ctx, "new/forest.zip");
    assert.equal(second.state, "imported");
    assert.equal(second.possible_update_of, (await archiveAt(lib.ctx, "forest.zip")).pack_id);
  }));

test("AC-I2 a released archive that fails is not held again when it is retried", () =>
  withImportLibrary(async (lib) => {
    await addZip(lib, "forest.zip", { "a.dat": "a" });
    await scanAndImport(lib);
    await addZip(lib, "new/forest.zip", { "b.dat": "b" });
    await scanAndImport(lib);
    const { id } = await archiveAt(lib.ctx, "new/forest.zip");
    await releaseHeldArchive(lib.ctx, id, "import");
    await runJobs({ ...lib, config: { ...lib.config, extractMaxFiles: 0 } });
    assert.equal((await archiveAt(lib.ctx, "new/forest.zip")).state, "failed");
    await retryFailedArchive(lib.ctx, id);
    await runJobs(lib);
    assert.equal((await archiveAt(lib.ctx, "new/forest.zip")).state, "imported");
  }));

test("AC-I12 numbered volumes are not updates of each other", () =>
  withImportLibrary(async (lib) => {
    await addZip(lib, "pack-vol1.zip", { "a.dat": "a" });
    await scanAndImport(lib);
    await addZip(lib, "pack-vol2.zip", { "b.dat": "b" });
    await scanAndImport(lib);
    assert.deepEqual(Object.values(await outcomes(lib.ctx)), ["imported", "imported"]);
  }));

test("AC-I18 unrelated packs with the same paths but other sizes are not flagged", () =>
  withImportLibrary(async (lib) => {
    await addZip(
      lib,
      "swords.zip",
      numbered(10, () => "a"),
    );
    await scanAndImport(lib);
    await addZip(
      lib,
      "potions.zip",
      numbered(10, () => "bb"),
    );
    await scanAndImport(lib);
    const potions = await archiveAt(lib.ctx, "potions.zip");
    assert.equal(potions.state, "imported");
    assert.equal(potions.possible_update_of, null);
  }));

test("AC-I4 a failed database write leaves nothing behind, and running again imports once", () =>
  withImportLibrary(async (lib) => {
    await addZip(lib, "pack.zip", { "a.dat": "a", "b.dat": "b" });
    await scan(lib);
    const { id } = await archiveAt(lib.ctx, "pack.zip");
    let failures = 1;
    const flaky = withQueryHook(lib.ctx, {
      before: (node) => {
        if (failures > 0 && writtenTable(node) === "files") {
          failures -= 1;
          throw new Error("Injected database failure.");
        }
      },
    });
    await assert.rejects(importArchive(flaky, lib.config, id), /Injected database failure/);
    assert.match((await outcomes(lib.ctx))["pack.zip"] ?? "", /^failed: .*Injected/);
    assert.deepEqual(await filesUnder(lib.inLibrary("unsorted")), []);
    assert.deepEqual(await filesUnder(lib.inLibrary(".satchel-tmp")), []);
    assert.equal((await assetRows(lib.ctx)).length, 0);

    await importArchive(flaky, lib.config, id);
    await assertOnePack(lib);
  }));

test("an internal error that quotes a path is stored without the folders above the library", () =>
  withImportLibrary(async (lib) => {
    await addZip(lib, "pack.zip", { "a.dat": "a" });
    await scan(lib);
    const { id } = await archiveAt(lib.ctx, "pack.zip");
    const broken = withQueryHook(lib.ctx, {
      before: (node) => {
        if (writtenTable(node) !== "files") return;
        throw new Error(`Could not use "${lib.inLibrary("unsorted/pack")}"`);
      },
    });
    await assert.rejects(importArchive(broken, lib.config, id));
    const { error } = await archiveAt(lib.ctx, "pack.zip");
    // The rest of the path is as the system writes it.
    const rest = join("unsorted", "pack");
    assert.equal(error, `The import stopped unexpectedly: Could not use "${rest}".`);
  }));

const PACK_FILES = { "a.dat": "a", "b.dat": "b" };
const MARKED_FILES = [
  { path: "a.dat", size: 1 },
  { path: "b.dat", size: 1 },
];
const KEPT_WARNING =
  'The folder "unsorted/pack" was left alone, because somebody may have used it.';

async function warningsOf(ctx: Context, path: string): Promise<readonly string[]> {
  return JSON.parse((await archiveAt(ctx, path)).report ?? "{}").warnings;
}

/** The state every recovery test must end in: one pack of two files, and nothing else on disk. */
async function assertOnePack(lib: Pick<ImportLibrary, "ctx" | "config">): Promise<void> {
  await assertPackAt(lib, "unsorted/pack");
  assert.deepEqual(await filesUnder(join(lib.config.libraryRoot, "unsorted")), [
    "pack/a.dat",
    "pack/b.dat",
  ]);
  assert.deepEqual(await warningsOf(lib.ctx, "pack.zip"), []);
}

async function assertPackAt(
  lib: Pick<ImportLibrary, "ctx" | "config">,
  rootPath: string,
): Promise<void> {
  assert.deepEqual(await outcomes(lib.ctx), { "pack.zip": "imported" });
  const packs = await packRows(lib.ctx);
  assert.deepEqual(
    packs.map((pack) => [pack.root_path, pack.status]),
    [[rootPath, "imported"]],
  );
  assert.equal((await fileRows(lib.ctx)).length, 2);
  assert.equal((await assetRows(lib.ctx)).length, 2);
  // Empty folders count too, because nothing would ever remove one after the import.
  assert.deepEqual(await readdir(join(lib.config.libraryRoot, ".satchel-tmp")), []);
}

/**
 * What must be true after a person added `mine.txt` to the pack's folder while its import was
 * dead. Either the rows were there already, or the folder was left as it was.
 */
async function assertAddedFileIsKept(lib: Pick<ImportLibrary, "ctx" | "config">): Promise<void> {
  const unsorted = join(lib.config.libraryRoot, "unsorted");
  assert.equal(await readFile(join(unsorted, "pack/mine.txt"), "utf8"), "keep me");
  const first = ["pack/a.dat", "pack/b.dat", "pack/mine.txt"];
  const isFinished = (await packRows(lib.ctx))[0]?.root_path === "unsorted/pack";
  await assertPackAt(lib, isFinished ? "unsorted/pack" : "unsorted/pack-2");
  const second = isFinished ? [] : ["pack-2/a.dat", "pack-2/b.dat"];
  assert.deepEqual(await filesUnder(unsorted), [...second, ...first]);
  assert.deepEqual(await warningsOf(lib.ctx, "pack.zip"), isFinished ? [] : [KEPT_WARNING]);
}

/** Says where a dying process stopped: after a database statement, or around a disk change. */
type Step = "statement" | `before ${FsCall}` | `after ${FsCall}`;

/**
 * Imports one archive in processes that each die at the given step, then once more to the end on
 * the same files. After the crash with the index `addAfter`, a person adds a file to the pack's
 * folder if it is there. Returns the steps of the last dying process, and whether a file was added.
 */
async function importWithCrashesAt(
  crashes: readonly number[],
  addAfter = -1,
): Promise<{ readonly steps: readonly Step[]; readonly isAdded: boolean }> {
  const root = await mkdtemp(join(tmpdir(), "satchel-crash-"));
  const config: Config = loadConfig({
    LIBRARY_ROOT: root,
    DATA_DIR: join(root, "data"),
    LICENSE_FETCH: "false",
  });
  const databaseFile = join(root, "test.sqlite");
  let steps: Step[] = [];
  let isAdded = false;
  try {
    await mkdir(config.downloadsDir);
    await writeZip(join(config.downloadsDir, "pack.zip"), PACK_FILES);
    for (const [index, crash] of crashes.entries()) {
      steps = [];
      const db = await openDatabase(databaseFile);
      const ctx = createContext(db, TEST_PERSON);
      await scan({ ctx, config });
      await requeueInterruptedJobs(ctx);
      // The job is running when the process dies, so only a restart can pick it up again.
      await claimNextJob(ctx);
      const { id } = await archiveAt(ctx, "pack.zip");
      let die: () => void = () => {};
      const died = new Promise<void>((resolve) => {
        die = resolve;
      });
      let isDead = false;
      const reach = async (step: Step): Promise<void> => {
        if (!isDead) steps.push(step);
        if (!isDead && steps.length !== crash) return;
        // Nothing of a dead process goes on, also not what ran beside the step it died at.
        isDead = true;
        die();
        await new Promise(() => {});
      };
      const dying = withQueryHook(ctx, { after: () => reach("statement") });
      await withFsHook(
        {
          before: (call) => reach(`before ${call}`),
          after: (call) => reach(`after ${call}`),
        },
        () => Promise.race([importArchive(dying, config, id), died]),
      );
      // Closing the connection rolls back an open transaction, as a dead process would.
      await db.destroy();
      if (index === addAfter && existsSync(join(root, "unsorted/pack"))) {
        isAdded = true;
        await writeFile(join(root, "unsorted/pack/mine.txt"), "keep me");
      }
    }
    const db = await openDatabase(databaseFile);
    try {
      const restarted = { ctx: createContext(db, TEST_PERSON), config };
      await runJobs(restarted);
      await (isAdded ? assertAddedFileIsKept : assertOnePack)(restarted);
    } finally {
      await db.destroy();
    }
    return { steps, isAdded };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const NO_CRASH = Number.POSITIVE_INFINITY;

/** The step at which a first import has just moved its folder into place. */
async function findMove(): Promise<number> {
  return (await importWithCrashesAt([NO_CRASH])).steps.lastIndexOf("after rename") + 1;
}

test("AC-A4 a crash at any database statement or disk change is recovered by the next run", async () => {
  const { steps } = await importWithCrashesAt([NO_CRASH]);
  assert.ok(steps.includes("after rename") && steps.includes("statement"));
  for (let step = 1; step <= steps.length; step += 1) await importWithCrashesAt([step]);
});

test("AC-A4 a crash while recovering from a crash after the move is recovered too", async () => {
  const moved = await findMove();
  const { steps } = await importWithCrashesAt([moved, NO_CRASH]);
  for (let step = 1; step <= steps.length; step += 1) await importWithCrashesAt([moved, step]);
});

test("AC-I23 a file a person adds after a crash at any step after the move is kept", async () => {
  const moved = await findMove();
  const { steps } = await importWithCrashesAt([NO_CRASH]);
  for (let step = moved; step <= steps.length; step += 1) {
    assert.ok((await importWithCrashesAt([step], 0)).isAdded, `step ${step}`);
  }
});

test("AC-I23 a file a person added stays when the recovery crashes at any step too", async () => {
  const moved = await findMove();
  const { steps } = await importWithCrashesAt([moved, NO_CRASH], 0);
  for (let step = 1; step <= steps.length; step += 1) await importWithCrashesAt([moved, step], 0);
});

test("AC-I23 a file a person adds after a crash at any step of a recovery is kept", async () => {
  const moved = await findMove();
  const { steps } = await importWithCrashesAt([moved, NO_CRASH]);
  let added = 0;
  for (let step = 1; step <= steps.length; step += 1) {
    if ((await importWithCrashesAt([moved, step], 1)).isAdded) added += 1;
  }
  assert.ok(added > 2 && added < steps.length, `${added} of ${steps.length}`);
});

/** A crash between the move and the rows: the folder is complete and marked, without any rows. */
async function leaveMovedFolder(lib: ImportLibrary): Promise<string> {
  await addZip(lib, "pack.zip", PACK_FILES);
  await scan(lib);
  const { id } = await archiveAt(lib.ctx, "pack.zip");
  await lib.ctx.db.updateTable("packs").set({ root_path: "unsorted/pack" }).execute();
  await writeTree(lib.inLibrary("unsorted/pack"), {
    [`.satchel-import-${id}`]: JSON.stringify(MARKED_FILES),
    ...PACK_FILES,
  });
  return id;
}

/** Each is a moved folder that is no longer, or cannot be shown to be, only the import's work. */
const CHANGED_FOLDERS: Readonly<
  Record<string, (folder: string, marker: string) => Promise<unknown>>
> = {
  "an added file": (folder) => writeFile(join(folder, "mine.txt"), "x"),
  "an added file in a new folder": (folder) => writeTree(folder, { "my/own.txt": "x" }),
  "an added empty folder": (folder) => mkdir(join(folder, "mine")),
  "an added link": (folder) => symlink("a.dat", join(folder, "link")),
  "a listed file of another size": (folder) => writeFile(join(folder, "a.dat"), "longer"),
  "a listed file replaced by a link": async (folder) => {
    await rm(join(folder, "a.dat"));
    // The link itself is as long as the path it holds, so its size alone would not give it away.
    await symlink("b", join(folder, "a.dat"));
  },
  "an empty marker": (_, marker) => writeFile(marker, ""),
  "a marker cut short": (_, marker) => truncate(marker, 20),
  "nothing but a damaged marker": async (folder, marker) => {
    for (const { path } of MARKED_FILES) await rm(join(folder, path));
    await writeFile(marker, "{}");
  },
  "a marker of another shape": (_, marker) => writeFile(marker, '{"files":[]}'),
  "a marker over the size limit": (_, marker) =>
    writeFile(marker, `${JSON.stringify(MARKED_FILES)}${" ".repeat(64 * 1024 * 1024)}`),
  "a marker with a wrong entry": (_, marker) =>
    writeFile(marker, JSON.stringify([...MARKED_FILES, { path: 1, size: "1" }])),
};

for (const [name, change] of Object.entries(CHANGED_FOLDERS)) {
  test(`AC-I23 a moved folder with ${name} is kept, without its marker`, () =>
    withImportLibrary(async (lib) => {
      const id = await leaveMovedFolder(lib);
      const folder = lib.inLibrary("unsorted/pack");
      const marker = join(folder, `.satchel-import-${id}`);
      await change(folder, marker);
      const before = (await readdir(folder, { recursive: true })).sort();
      await importArchive(lib.ctx, lib.config, id);
      assert.deepEqual(
        (await readdir(folder, { recursive: true })).sort(),
        before.filter((path) => path !== `.satchel-import-${id}`),
      );
      await assertPackAt(lib, "unsorted/pack-2");
      assert.deepEqual(await warningsOf(lib.ctx, "pack.zip"), [KEPT_WARNING]);
    }));
}

for (const [name, path] of [
  ["marker", (id: string) => `unsorted/pack/.satchel-import-${id}`],
  ["subfolder", (_: string) => "unsorted/pack/sub"],
] as const) {
  test(`AC-I23 a moved folder with a ${name} that cannot be read is kept, and blocks nothing`, () =>
    withImportLibrary(async (lib) => {
      const id = await leaveMovedFolder(lib);
      await mkdir(lib.inLibrary("unsorted/pack/sub"));
      const marked = [...MARKED_FILES, { path: "sub/c.dat", size: 1 }];
      await writeFile(lib.inLibrary(`unsorted/pack/.satchel-import-${id}`), JSON.stringify(marked));
      if (!CAN_DENY_READING) return;
      denyReading(lib.inLibrary(path(id)));
      try {
        await importArchive(lib.ctx, lib.config, id);
        await assertPackAt(lib, "unsorted/pack-2");
        assert.deepEqual(await warningsOf(lib.ctx, "pack.zip"), [KEPT_WARNING]);
        assert.equal(await readFile(lib.inLibrary("unsorted/pack/a.dat"), "utf8"), "a");
      } finally {
        if (name === "subfolder") allowReading(lib.inLibrary(path(id)));
      }
    }));
}

test("AC-I23 a link named like the marker proves nothing, and is kept with its folder", () =>
  withImportLibrary(async (lib) => {
    const id = await leaveMovedFolder(lib);
    const marker = lib.inLibrary(`unsorted/pack/.satchel-import-${id}`);
    await rename(marker, lib.inLibrary("list.json"));
    await symlink(lib.inLibrary("list.json"), marker);
    await importArchive(lib.ctx, lib.config, id);
    assert.equal((await filesUnder(lib.inLibrary("unsorted/pack"))).length, 3);
    assert.ok((await lstat(marker)).isSymbolicLink());
    await assertPackAt(lib, "unsorted/pack-2");
  }));

test("AC-I23 a link to a moved folder that a person put at its path is kept", () =>
  withImportLibrary(async (lib) => {
    const id = await leaveMovedFolder(lib);
    await rename(lib.inLibrary("unsorted/pack"), lib.inLibrary("elsewhere"));
    await symlink(lib.inLibrary("elsewhere"), lib.inLibrary("unsorted/pack"));
    await importArchive(lib.ctx, lib.config, id);
    assert.ok((await lstat(lib.inLibrary("unsorted/pack"))).isSymbolicLink());
    assert.equal(await readFile(lib.inLibrary("elsewhere/a.dat"), "utf8"), "a");
    await assertPackAt(lib, "unsorted/pack-2");
  }));

test("AC-I4 a moved folder that lost a listed file is still removed", () =>
  withImportLibrary(async (lib) => {
    const id = await leaveMovedFolder(lib);
    await rm(lib.inLibrary("unsorted/pack/a.dat"));
    await importArchive(lib.ctx, lib.config, id);
    await assertOnePack(lib);
  }));

test("AC-I23 the report names a kept folder after imports that were held or failed", () =>
  withImportLibrary(async (lib) => {
    const id = await leaveMovedFolder(lib);
    await writeFile(lib.inLibrary("unsorted/pack/mine.txt"), "keep me");
    const source = await lib.inDownloads("pack.zip");
    const aside = await lib.inDownloads("aside.tmp");
    await rename(source, aside);
    await assert.rejects(importArchive(lib.ctx, lib.config, id), /not in downloads any more/);
    await rename(aside, source);
    await importArchive(lib.ctx, lib.config, id);
    await assertAddedFileIsKept(lib);
  }));

test("AC-I23 the report names every folder that was kept", () =>
  withImportLibrary(async (lib) => {
    const id = await leaveMovedFolder(lib);
    for (const folder of ["unsorted/pack", "unsorted/pack-2"]) {
      await lib.ctx.db.updateTable("packs").set({ root_path: folder }).execute();
      await writeTree(lib.inLibrary(folder), { "mine.txt": "keep me" });
      const before = async (call: FsCall): Promise<void> => {
        if (call === "mkdtemp") throw new Error("Injected extraction failure.");
      };
      await assert.rejects(
        withFsHook({ before }, () => importArchive(lib.ctx, lib.config, id)),
        /Injected/,
      );
    }
    await importArchive(lib.ctx, lib.config, id);
    await assertPackAt(lib, "unsorted/pack-3");
    assert.deepEqual(await warningsOf(lib.ctx, "pack.zip"), [
      KEPT_WARNING,
      KEPT_WARNING.replace("unsorted/pack", "unsorted/pack-2"),
    ]);
  }));

test("AC-I23 the report leaves out kept folders that are gone, and the pack's own folder", () =>
  withImportLibrary(async (lib) => {
    const id = await leaveMovedFolder(lib);
    const kept = ["unsorted/pack", "unsorted/gone", "unsorted/pack-2"];
    await lib.ctx.db
      .updateTable("archives")
      .set({ kept_folders: JSON.stringify(kept) })
      .execute();
    // The person emptied the first one and used it again, so the pack takes the second name, which
    // was once given up too.
    await writeFile(lib.inLibrary("unsorted/pack/mine.txt"), "keep me");
    await importArchive(lib.ctx, lib.config, id);
    await assertPackAt(lib, "unsorted/pack-2");
    assert.deepEqual(await warningsOf(lib.ctx, "pack.zip"), [KEPT_WARNING]);
  }));

test("AC-I23 a file added while the rows are written is kept when that write fails", () =>
  withImportLibrary(async (lib) => {
    await addZip(lib, "pack.zip", PACK_FILES);
    await scan(lib);
    const { id } = await archiveAt(lib.ctx, "pack.zip");
    const broken = withQueryHook(lib.ctx, {
      before: (node) => {
        if (writtenTable(node) !== "files") return;
        writeFileSync(lib.inLibrary("unsorted/pack/mine.txt"), "keep me");
        throw new Error("Injected database failure.");
      },
    });
    await assert.rejects(importArchive(broken, lib.config, id), /Injected/);
    assert.equal((await packRows(lib.ctx))[0]?.root_path, `.satchel-tmp/${id}`);
    await importArchive(lib.ctx, lib.config, id);
    await assertAddedFileIsKept(lib);
  }));

test("a pack that holds a file named like its own marker fails with a clear reason", () =>
  withImportLibrary(async (lib) => {
    const folder = await lib.inDownloads("pack");
    await writeTree(folder, PACK_FILES);
    await scan(lib);
    const { id } = await archiveAt(lib.ctx, "pack");
    await writeTree(folder, { [`.satchel-import-${id}`]: "x" });
    // The id is only known after the first scan, so the row is pointed at the new content.
    const { sha256 } = await hashFolder(folder);
    const seen = await takeSnapshot(lib.config.downloadsDir, "pack", "folder");
    assert.ok(seen);
    await lib.ctx.db
      .updateTable("archives")
      .set({ sha256, size: seen.size, file_count: seen.fileCount, mtime_ms: seen.mtimeMs })
      .execute();
    await assert.rejects(
      importArchive(lib.ctx, lib.config, id),
      /has a file "\.satchel-import-\w+", a name that Satchel needs/,
    );
    assert.deepEqual(await filesUnder(lib.inLibrary("unsorted")), []);
  }));

test("a marker that cannot be removed leaves a warning, and a later job or scan removes it", () =>
  withImportLibrary(async (lib) => {
    for (const cleanUp of ["job", "scan"]) {
      const path = `${cleanUp}.zip`;
      await addZip(lib, path, { [`${cleanUp}.dat`]: cleanUp });
      await scan(lib);
      const { id } = await archiveAt(lib.ctx, path);
      const marker = lib.inLibrary(`unsorted/${cleanUp}/.satchel-import-${id}`);
      const before = async (call: FsCall, target: string): Promise<void> => {
        if (call === "rm" && target === marker) {
          throw Object.assign(new Error("EPERM: rm"), { code: "EPERM" });
        }
      };
      const blocked = () => withFsHook({ before }, () => importArchive(lib.ctx, lib.config, id));
      await blocked();
      await blocked();
      const archive = await archiveAt(lib.ctx, path);
      assert.deepEqual([archive.state, archive.error], ["imported", null]);
      const warnings = await warningsOf(lib.ctx, path);
      assert.equal(warnings.length, 1, "a second failure adds no second warning");
      assert.match(warnings[0] ?? "", /\.satchel-import-\w+" could not be removed/);
      assert.ok(existsSync(marker));

      await withFsHook({ before }, () => scan(lib));
      assert.ok(existsSync(marker), "a scan goes on when it cannot remove the marker either");
      if (cleanUp === "job") await importArchive(lib.ctx, lib.config, id);
      else await scan(lib);
      assert.deepEqual(await filesUnder(lib.inLibrary(`unsorted/${cleanUp}`)), [`${cleanUp}.dat`]);
    }
  }));

test("AC-I4 a moved folder does not stay behind when its archive is gone at the rerun", () =>
  withImportLibrary(async (lib) => {
    const id = await leaveMovedFolder(lib);
    await rm(await lib.inDownloads("pack.zip"));
    await assert.rejects(importArchive(lib.ctx, lib.config, id), /not in downloads any more/);
    assert.deepEqual(await filesUnder(lib.inLibrary("unsorted")), []);
    assert.equal((await packRows(lib.ctx))[0]?.root_path, `.satchel-tmp/${id}`);
  }));

test("AC-I4 a moved folder does not stay behind when the rerun is held as a possible update", () =>
  withImportLibrary(async (lib) => {
    const id = await leaveMovedFolder(lib);
    await writeZip(await lib.inDownloads("new/pack.zip"), { "c.dat": "c" });
    await scan(lib);
    await importArchive(lib.ctx, lib.config, (await archiveAt(lib.ctx, "new/pack.zip")).id);
    await importArchive(lib.ctx, lib.config, id);
    assert.equal((await archiveAt(lib.ctx, "pack.zip")).state, "held");
    assert.deepEqual(await filesUnder(lib.inLibrary("unsorted")), ["pack-2/c.dat"]);
  }));

test("AC-I23 a person's folder at the reserved path of a crashed import is never removed", () =>
  withImportLibrary(async (lib) => {
    const id = await leaveMovedFolder(lib);
    // The person cleared the leftover and put something of their own there.
    await rm(lib.inLibrary("unsorted/pack"), { recursive: true });
    await writeTree(lib.inLibrary("unsorted/pack"), {
      "mine.txt": "keep me",
      ".satchel-import-someone-else": "",
    });
    await importArchive(lib.ctx, lib.config, id);
    assert.deepEqual(await filesUnder(lib.inLibrary("unsorted")), [
      "pack-2/a.dat",
      "pack-2/b.dat",
      "pack/.satchel-import-someone-else",
      "pack/mine.txt",
    ]);
    assert.deepEqual(await warningsOf(lib.ctx, "pack.zip"), [KEPT_WARNING]);
    assert.equal((await packRows(lib.ctx))[0]?.root_path, "unsorted/pack-2");
  }));

test("a rerun for an imported archive removes a leftover marker and does nothing else", () =>
  withImportLibrary(async (lib) => {
    await addZip(lib, "pack.zip", { "a.dat": "a", "b.dat": "b" });
    await scanAndImport(lib);
    const { id } = await archiveAt(lib.ctx, "pack.zip");
    await writeTree(lib.inLibrary("unsorted/pack"), { [`.satchel-import-${id}`]: "" });
    await importArchive(lib.ctx, lib.config, id);
    await assertOnePack(lib);
  }));

/** Runs an import while `meddle` acts as another process right before the move into place. */
function importWithMeddling(
  lib: ImportLibrary,
  id: string,
  meddle: () => Promise<void>,
): Promise<void> {
  let isDone = false;
  const before = async (call: FsCall, path: string): Promise<void> => {
    if (isDone || call !== "rename" || !path.includes(".satchel-tmp")) return;
    isDone = true;
    await meddle();
  };
  return withFsHook({ before }, () => importArchive(lib.ctx, lib.config, id));
}

const INTERRUPTED = "The import was interrupted 3 times.";

test("AC-A12 an import that was started 3 times fails, leaves nothing behind, and can be retried", () =>
  withImportLibrary(async (lib) => {
    const id = await leaveMovedFolder(lib);
    await writeTree(lib.inLibrary(`.satchel-tmp/${id}`), {
      "pack/a.dat": "half",
      "nested-x/1": "PK",
    });
    await leaveKilled(lib, "import-archive", 3);
    await scanAndImport(lib);
    assert.deepEqual(await outcomes(lib.ctx), { "pack.zip": `failed: ${INTERRUPTED}` });
    const [pack] = await packRows(lib.ctx);
    assert.deepEqual([pack?.root_path, pack?.status], [`.satchel-tmp/${id}`, "staged"]);
    assert.deepEqual(await filesUnder(lib.inLibrary("unsorted")), []);
    assert.deepEqual(await filesUnder(lib.inLibrary(".satchel-tmp")), []);
    const job = await lib.ctx.db.selectFrom("jobs").selectAll().executeTakeFirstOrThrow();
    assert.deepEqual([job.state, job.error], ["failed", INTERRUPTED]);

    await scanAndImport(lib);
    assert.equal((await archiveAt(lib.ctx, "pack.zip")).state, "failed", "a scan does not retry");
    await retryFailedArchive(lib.ctx, id);
    await leaveKilled(lib, "import-archive", 2);
    await runJobs(lib);
    await assertOnePack(lib);
  }));

test("AC-A12 a crash while an import is given up leaves it to the next start, or to a retry", () =>
  withImportLibrary(async (lib) => {
    const id = await leaveMovedFolder(lib);
    await leaveKilled(lib, "import-archive", 3);
    const broken = withQueryHook(lib.ctx, {
      before: (node) => {
        if (writtenTable(node) === "archives") throw new Error("Injected crash.");
      },
    });
    const handlers = createImportHandlers(broken, lib.config);
    await assert.rejects(
      handlers["import-archive"]({ archiveId: id }, { attempts: 4 }),
      /Injected crash/,
    );
    await leaveKilled(lib, "import-archive", 4);
    await runJobs(lib);
    assert.deepEqual(await outcomes(lib.ctx), { "pack.zip": `failed: ${INTERRUPTED}` });

    // The archive was marked as failed, and the process died before its job was.
    await lib.ctx.db.updateTable("jobs").set({ state: "running" }).execute();
    await retryFailedArchive(lib.ctx, id);
    await runJobs(lib);
    await assertOnePack(lib);
  }));

test("AC-A12 an import that was killed after its rows were written is finished, not failed", () =>
  withImportLibrary(async (lib) => {
    await addZip(lib, "pack.zip", PACK_FILES);
    await scanAndImport(lib);
    await lib.ctx.db.updateTable("jobs").set({ state: "running", attempts: 3 }).execute();
    const { id } = await archiveAt(lib.ctx, "pack.zip");
    await writeTree(lib.inLibrary("unsorted/pack"), { [`.satchel-import-${id}`]: "" });
    await runJobs(lib);
    await assertOnePack(lib);
  }));

test("AC-A12 a person's file in the folder of an import that is given up is kept", () =>
  withImportLibrary(async (lib) => {
    const id = await leaveMovedFolder(lib);
    await writeFile(lib.inLibrary("unsorted/pack/mine.txt"), "keep me");
    await leaveKilled(lib, "import-archive", 3);
    await runJobs(lib);
    assert.equal((await archiveAt(lib.ctx, "pack.zip")).state, "failed");
    await retryFailedArchive(lib.ctx, id);
    await runJobs(lib);
    await assertAddedFileIsKept(lib);
  }));

test("AC-A8 an import does not finish an archive that another process finished", () =>
  withImportLibrary(async (lib) => {
    await addZip(lib, "pack.zip", { "a.dat": "a" });
    await scan(lib);
    const { id } = await archiveAt(lib.ctx, "pack.zip");
    const finish = async (): Promise<void> => {
      await lib.ctx.db.updateTable("archives").set({ state: "imported", report: "{}" }).execute();
      await lib.ctx.db.updateTable("packs").set({ status: "imported" }).execute();
    };
    await assert.rejects(importWithMeddling(lib, id, finish));
    const archive = await archiveAt(lib.ctx, "pack.zip");
    assert.deepEqual([archive.state, archive.error, archive.report], ["imported", null, "{}"]);
    assert.equal((await packRows(lib.ctx))[0]?.root_path, "unsorted/pack");
    assert.ok(
      (await filesUnder(lib.inLibrary("unsorted/pack"))).includes("a.dat"),
      "the folder of an imported pack is never removed",
    );
    assert.equal((await fileRows(lib.ctx)).length, 0);
  }));

test("AC-A8 an import does not write rows for a folder the pack no longer points to", () =>
  withImportLibrary(async (lib) => {
    await addZip(lib, "pack.zip", { "a.dat": "a" });
    await scan(lib);
    const { id } = await archiveAt(lib.ctx, "pack.zip");
    const move = async (): Promise<void> => {
      await lib.ctx.db.updateTable("packs").set({ root_path: "unsorted/other" }).execute();
    };
    await assert.rejects(importWithMeddling(lib, id, move));
    assert.equal((await archiveAt(lib.ctx, "pack.zip")).state, "failed");
    assert.equal((await fileRows(lib.ctx)).length, 0);
    await importArchive(lib.ctx, lib.config, id);
    assert.deepEqual(await filesUnder(lib.inLibrary("unsorted")), ["pack/a.dat"]);
  }));

test("AC-A8 an imported archive cannot be marked as failed or held", () =>
  withImportLibrary(async (lib) => {
    await addZip(lib, "pack.zip", { "a.dat": "a" });
    await scanAndImport(lib);
    const { id } = await archiveAt(lib.ctx, "pack.zip");
    const target = await getImportTarget(lib.ctx, id);
    const failure = { message: "No.", reason: null };
    await assert.rejects(markArchiveFailed(lib.ctx, target, failure, "x"), /already imported/);
    const update = { packId: target.packId, sameFiles: 1, files: 1 };
    await assert.rejects(holdArchive(lib.ctx, target, update, "x"), /already imported/);
    assert.deepEqual(await outcomes(lib.ctx), { "pack.zip": "imported" });
    assert.equal((await packRows(lib.ctx))[0]?.root_path, "unsorted/pack");
  }));

for (const [moment, isMoment] of [
  // Extraction ends by removing its staging folder.
  ["during extraction", (call: FsCall, path: string) => call === "rm" && path.includes("nested-")],
  ["after hashing", (call: FsCall, path: string) => call === "mkdir" && path.endsWith("unsorted")],
] as const) {
  test(`AC-A8 files that vanish ${moment} fail the import instead of shrinking the pack`, () =>
    withImportLibrary(async (lib) => {
      await addZip(lib, "pack.zip", { "a.dat": "a", "b.dat": "b" });
      await scan(lib);
      const { id } = await archiveAt(lib.ctx, "pack.zip");
      let vanished = 0;
      const after = async (call: FsCall, path: string): Promise<void> => {
        if (vanished > 0 || !isMoment(call, path)) return;
        vanished += 1;
        unlinkSync(lib.inLibrary(`.satchel-tmp/${id}/pack/a.dat`));
      };
      await assert.rejects(
        withFsHook({ after }, () => importArchive(lib.ctx, lib.config, id)),
        /files changed during/,
      );
      assert.equal(vanished, 1);
      assert.deepEqual(await filesUnder(lib.inLibrary("unsorted")), []);
      await importArchive(lib.ctx, lib.config, id);
      await assertOnePack(lib);
    }));
}

/** Imports an archive with files at two depths, and gives each step that matters for a power loss. */
async function traceFlushes(lib: ImportLibrary): Promise<readonly string[]> {
  await addZip(lib, "pack.zip", { "a.dat": "a", "deep/er/b.dat": "b", "in.zip": NESTED_ZIP });
  await scan(lib);
  const { id } = await archiveAt(lib.ctx, "pack.zip");
  const trace: string[] = [];
  const note = (step: string, path: string): void => {
    const shown = withSlashes(relative(lib.config.libraryRoot, path)).replaceAll(id, "ID");
    trace.push(`${step} ${shown.replace(".satchel-tmp/ID/pack", "TEMP")}`.trim());
  };
  const watched = withQueryHook(lib.ctx, {
    before: (node) => {
      if (writtenTable(node) === "files") trace.push("rows");
    },
  });
  const after = async (call: FsCall, path: string): Promise<void> => {
    if (call === "rename") note("rename", path);
    if (call === "writeFile") note("marker", path);
  };
  const before = async (call: FsCall, path: string): Promise<void> => {
    if (call === "sync") note("flush", path);
  };
  await withFsHook({ before, after }, () => importArchive(watched, lib.config, id));
  return trace;
}

const NESTED_ZIP = rawZip([{ name: "c.dat", data: "c" }]);

test("AC-I28 files, folders, the move and the folder above are flushed in order before the rows", () =>
  withImportLibrary(async (lib) => {
    const trace = await traceFlushes(lib);
    const files = ["flush TEMP/a.dat", "flush TEMP/deep/er/b.dat", "flush TEMP/in/c.dat"];
    const folders = ["flush TEMP", "flush TEMP/deep", "flush TEMP/deep/er", "flush TEMP/in"];
    assert.deepEqual(trace.slice(0, 3).toSorted(), files);
    assert.equal(trace[3], "marker TEMP/.satchel-import-ID");
    assert.deepEqual(trace.slice(4, 8).toSorted(), folders);
    assert.equal(trace[8], "rename TEMP");
    assert.deepEqual(trace.slice(9, 11).toSorted(), ["flush", "flush unsorted"]);
    assert.equal(trace[11], "rows");
  }));

/** Runs the import of a small pack in which flushing `path` fails. An empty one is the library. */
async function importWithFailingFlush(
  lib: ImportLibrary,
  name: string,
  path: string,
  code: string,
): Promise<string> {
  await addZip(lib, `${name}.zip`, { [`sub/${name}.dat`]: name, "top.dat": name });
  await scan(lib);
  const { id } = await archiveAt(lib.ctx, `${name}.zip`);
  let isReached = false;
  const before = async (call: FsCall, at: string): Promise<void> => {
    if (call !== "sync" || at !== lib.inLibrary(path.replace("TEMP", `.satchel-tmp/${id}/pack`))) {
      return;
    }
    isReached = true;
    throw Object.assign(new Error(`${code}: fsync`), { code, syscall: "fsync" });
  };
  await withFsHook({ before }, () => importArchive(lib.ctx, lib.config, id)).catch(() => {});
  assert.ok(isReached, `${path} was not flushed.`);
  return id;
}

test("AC-I28 a flush that fails fails the import, leaves nothing behind and can be retried", () =>
  withImportLibrary(async (lib) => {
    const cases = [
      ["file", "TEMP/sub/file.dat", "EIO", /disk reported the error EIO\./],
      ["full", "TEMP/sub/full.dat", "ENOSPC", /disk is full/],
      ["odd", "TEMP/sub/odd.dat", "EINVAL", /disk reported the error EINVAL\./],
      ["folder", "TEMP/sub", "EIO", /disk reported the error EIO\./],
      ["moved", "unsorted", "EIO", /disk reported the error EIO\./],
    ] as const;
    for (const [name, path, code, reason] of cases) {
      const id = await importWithFailingFlush(lib, name, path, code);
      const { state, error } = await archiveAt(lib.ctx, `${name}.zip`);
      assert.equal(state, "failed", name);
      assert.match(error ?? "", reason);
      assert.deepEqual(await filesUnder(lib.inLibrary("unsorted")), []);
      assert.deepEqual(await readdir(lib.inLibrary(".satchel-tmp")), []);
      await retryFailedArchive(lib.ctx, id);
      await runJobs(lib);
      const files = [`${name}/sub/${name}.dat`, `${name}/top.dat`];
      assert.deepEqual(await filesUnder(lib.inLibrary("unsorted")), files);
      await rm(lib.inLibrary(`unsorted/${name}`), { recursive: true });
    }
  }));

test("AC-I28 a file system that cannot flush folders does not stop an import", () =>
  withImportLibrary(async (lib) => {
    for (const [name, path, code] of [
      ["one", "TEMP/sub", "EINVAL"],
      ["two", "TEMP", "ENOTSUP"],
      ["three", "unsorted", "EINVAL"],
      ["four", "", "ENOTSUP"],
    ] as const) {
      await importWithFailingFlush(lib, name, path, code);
      assert.equal((await archiveAt(lib.ctx, `${name}.zip`)).state, "imported", name);
    }
  }));

test("AC-I27 nested archives are staged in the import's own folder of the library", () =>
  withImportLibrary(async (lib) => {
    await addZip(lib, "pack.zip", {
      "a.dat": "a",
      "b.zip": rawZip([{ name: "c.dat", data: "c" }]),
    });
    await scan(lib);
    const { id } = await archiveAt(lib.ctx, "pack.zip");
    const made: string[] = [];
    const before = async (call: FsCall, path: string): Promise<void> => {
      if (call === "mkdtemp") made.push(path);
    };
    await withFsHook({ before }, () => importArchive(lib.ctx, lib.config, id));
    assert.deepEqual(made, [lib.inLibrary(`.satchel-tmp/${id}/nested-`)]);
    assert.deepEqual(await filesUnder(lib.inLibrary("unsorted/pack")), ["a.dat", "b/c.dat"]);
    assert.deepEqual(await readdir(lib.inLibrary(".satchel-tmp")), []);
  }));

test("a temporary folder that cannot be removed does not undo a finished import", () =>
  withImportLibrary(async (lib) => {
    await addZip(lib, "pack.zip", { "a.dat": "a", "b.dat": "b" });
    await scan(lib);
    const { id } = await archiveAt(lib.ctx, "pack.zip");
    const before = async (call: FsCall, path: string): Promise<void> => {
      if (call === "rm" && path.endsWith(join(".satchel-tmp", id))) throw new Error("Injected.");
    };
    await withFsHook({ before }, () => importArchive(lib.ctx, lib.config, id));
    assert.deepEqual(await outcomes(lib.ctx), { "pack.zip": "imported" });
    const [warning] = await warningsOf(lib.ctx, "pack.zip");
    assert.match(warning ?? "", new RegExp(`"\\.satchel-tmp/${id}" could not be removed`));
  }));

test("a system error is stored as a plain sentence, and the original stays as the cause", () =>
  withImportLibrary(async (lib) => {
    await addZip(lib, "pack.zip", { "a.dat": "a" });
    await scan(lib);
    const { id } = await archiveAt(lib.ctx, "pack.zip");
    const original = Object.assign(
      new Error(`ENOSPC: no space left on device, rename '${lib.config.libraryRoot}/x'`),
      { code: "ENOSPC", syscall: "rename" },
    );
    const full = async (): Promise<void> => {
      throw original;
    };
    await assert.rejects(importWithMeddling(lib, id, full), (error: Error) => {
      assert.equal(error.cause, original);
      return true;
    });
    const { error } = await archiveAt(lib.ctx, "pack.zip");
    assert.match(error ?? "", /disk is full.*\.$/);
    assert.ok(!error?.includes(lib.config.libraryRoot));
  }));

test("AC-I4 a crash during extraction or while replacing the folder is cleaned up", () =>
  withImportLibrary(async (lib) => {
    await addZip(lib, "pack.zip", { "a.dat": "a", "b.dat": "b" });
    await scan(lib);
    const { id } = await archiveAt(lib.ctx, "pack.zip");
    await lib.ctx.db.updateTable("packs").set({ root_path: "unsorted/pack" }).execute();
    await writeTree(lib.inLibrary("unsorted/pack"), {
      [`.satchel-import-${id}`]: JSON.stringify([
        { path: "a.dat", size: 4 },
        { path: "old/stale.dat", size: 1 },
      ]),
      "a.dat": "half",
      "old/stale.dat": "x",
    });
    await writeTree(lib.inLibrary(`.satchel-tmp/${id}`), {
      "pack/a.dat": "ha",
      "nested-x/1": "PK",
    });
    await writeTree(lib.inLibrary(".satchel-tmp/other"), { "keep.dat": "x" });
    await runJobs(lib);
    assert.deepEqual(await filesUnder(lib.inLibrary(".satchel-tmp")), ["other/keep.dat"]);
    await rm(lib.inLibrary(".satchel-tmp/other"), { recursive: true });
    await assertOnePack(lib);
  }));

test("an import that already finished does nothing when its job runs again", () =>
  withImportLibrary(async (lib) => {
    await addZip(lib, "pack.zip", { "a.dat": "a", "b.dat": "b" });
    await scanAndImport(lib);
    await importArchive(lib.ctx, lib.config, (await archiveAt(lib.ctx, "pack.zip")).id);
    await assertOnePack(lib);
  }));

test("AC-I23 an unrelated folder at the destination is untouched, even after a failed import", () =>
  withImportLibrary(async (lib) => {
    await writeTree(lib.inLibrary("unsorted/pack"), { "mine.txt": "keep me" });
    await addZip(lib, "pack.zip", { "a.dat": "a" });
    await scan(lib);
    const { id } = await archiveAt(lib.ctx, "pack.zip");
    const broken = withQueryHook(lib.ctx, {
      before: (node) => {
        if (writtenTable(node) === "files") throw new Error("Injected database failure.");
      },
    });
    await assert.rejects(importArchive(broken, lib.config, id), /Injected/);
    // Someone takes the freed name before the retry. It is theirs now.
    await writeTree(lib.inLibrary("unsorted/pack-2"), { "also-mine.txt": "keep me" });
    await importArchive(lib.ctx, lib.config, id);
    assert.deepEqual(await filesUnder(lib.inLibrary("unsorted")), [
      "pack-2/also-mine.txt",
      "pack-3/a.dat",
      "pack/mine.txt",
    ]);
    assert.equal((await packRows(lib.ctx))[0]?.root_path, "unsorted/pack-3");
  }));

test("AC-I23 a folder that appears during the import is kept, and the pack takes the next name", () =>
  withImportLibrary(async (lib) => {
    await addZip(lib, "pack.zip", { "a.dat": "a" });
    await scan(lib);
    const { id } = await archiveAt(lib.ctx, "pack.zip");
    await importWithMeddling(lib, id, () =>
      writeTree(lib.inLibrary("unsorted/pack"), { "mine.txt": "keep me" }),
    );
    assert.deepEqual(await filesUnder(lib.inLibrary("unsorted")), [
      "pack-2/a.dat",
      "pack/mine.txt",
    ]);
    assert.equal((await packRows(lib.ctx))[0]?.root_path, "unsorted/pack-2");
  }));

test("AC-I23 a person's empty folder that appears during the import is kept too", () =>
  withImportLibrary(async (lib) => {
    await addZip(lib, "pack.zip", { "a.dat": "a" });
    await scan(lib);
    const { id } = await archiveAt(lib.ctx, "pack.zip");
    // Made after the reservation and before the move, when the library folder is prepared.
    let isMade = false;
    const after = async (call: FsCall, path: string): Promise<void> => {
      if (isMade || call !== "mkdir" || !path.endsWith("unsorted")) return;
      isMade = true;
      mkdirSync(lib.inLibrary("unsorted/pack"));
    };
    await withFsHook({ after }, () => importArchive(lib.ctx, lib.config, id));
    assert.equal(isMade, true);
    assert.deepEqual(readdirSync(lib.inLibrary("unsorted/pack")), []);
    assert.deepEqual(await filesUnder(lib.inLibrary("unsorted")), ["pack-2/a.dat"]);
  }));

test("packs that want the same folder at the same time get one each", () =>
  withImportLibrary(
    async (lib) => {
      const names = ["forest pack.zip", "forest-pack.zip", "forest_pack.zip", "Forest.Pack.zip"];
      for (const [n, name] of names.entries()) {
        await addZip(lib, name, { [`${"x".repeat(n + 1)}.dat`]: "x".repeat(n + 1) });
      }
      await scanAndImport(lib);
      const packs = await packRows(lib.ctx);
      assert.deepEqual(packs.map((pack) => pack.root_path).sort(), [
        "unsorted/forest-pack",
        "unsorted/forest-pack-2",
        "unsorted/forest-pack-3",
        "unsorted/forest-pack-4",
      ]);
      for (const pack of packs) {
        const rows = (await fileRows(lib.ctx)).filter((row) => row.pack_id === pack.id);
        assert.deepEqual(
          await filesUnder(lib.inLibrary(pack.root_path)),
          rows.map((row) => row.rel_path),
        );
      }
    },
    { jobConcurrency: 4 },
  ));

test("AC-I20 a collection named Downloads never places a pack inside downloads", () =>
  withImportLibrary(async (lib) => {
    await addZip(lib, "pack.zip", { "a.dat": "a" });
    await scan(lib);
    const collectionId = lib.ctx.newId();
    await lib.ctx.db
      .insertInto("collections")
      .values({ id: collectionId, name: "Downloads", slug: "downloads", ...auditStamp(lib.ctx) })
      .execute();
    await lib.ctx.db.updateTable("packs").set({ collection_id: collectionId }).execute();
    await runJobs(lib);
    assert.equal((await packRows(lib.ctx))[0]?.root_path, "downloads-2/pack");
    assert.deepEqual(await filesUnder(lib.inLibrary("downloads-2/pack")), ["a.dat"]);
    assert.deepEqual(await filesUnder(lib.config.downloadsDir), ["pack.zip"]);
  }));

test("AC-I21 a corrupt image or sound is cataloged with a warning inside a good pack", () =>
  withImportLibrary(async (lib) => {
    await addZip(lib, "pack.zip", {
      "good.png": await makePng(8, 8),
      "bad.png": "not an image",
      "bad.ogg": "not a sound",
    });
    await scanAndImport(lib);
    const archive = await archiveAt(lib.ctx, "pack.zip");
    assert.equal(archive.state, "imported");
    const { warnings } = JSON.parse(archive.report ?? "") as { warnings: string[] };
    assert.equal(warnings.length, 2);
    assert.match(warnings.join(" "), /"bad\.ogg".*"bad\.png"/);
    assert.deepEqual(
      (await fileRows(lib.ctx)).map((row) => [row.rel_path, row.width]),
      [
        ["bad.ogg", null],
        ["bad.png", null],
        ["good.png", 8],
      ],
    );
  }));

test("AC-U200 the reason of a failed import does not repeat the name of the archive", () =>
  withImportLibrary(async (lib) => {
    await addZip(lib, "forest-empty.zip", {});
    await writeFile(await lib.inDownloads("forest-broken.zip"), "no zip");
    await writeFile(await lib.inDownloads("forest-tool.7z"), "no 7z");
    await scanAndImport(lib);
    assert.deepEqual(await outcomes(lib.ctx), {
      "forest-broken.zip": "failed: The archive could not be read as a zip.",
      "forest-empty.zip": "failed: The archive holds no files.",
      "forest-tool.7z":
        "failed: The archive needs the 7-Zip binary. Set SEVENZIP_PATH to its location.",
    });
  }));

test("AC-I9 AC-I21 bad archives fail with their reason and do not block others", () =>
  withImportLibrary(async (lib) => {
    await addZip(lib, "empty.zip", {});
    await addZip(lib, "locked.zip", { "a.dat": "a" });
    await markZipEncrypted(await lib.inDownloads("locked.zip"));
    await addZip(lib, "short.zip", { "a.dat": "a".repeat(500) });
    await truncate(await lib.inDownloads("short.zip"), 60);
    await addZip(lib, "zz-good.zip", { "a.dat": "a" });
    await scanAndImport(lib);
    const results = await outcomes(lib.ctx);
    assert.match(results["empty.zip"] ?? "", /^failed: .*holds no files\.$/);
    assert.match(results["locked.zip"] ?? "", /^failed: .*password protected\.$/);
    assert.match(results["short.zip"] ?? "", /^failed: .+\.$/);
    assert.equal(results["zz-good.zip"], "imported");

    const jobs = await lib.ctx.db.selectFrom("jobs").select(["state", "error"]).execute();
    assert.equal(jobs.filter((job) => job.state === "failed" && job.error !== null).length, 3);
    assert.deepEqual(await filesUnder(lib.inLibrary("unsorted")), ["zz-good/a.dat"]);

    await addZip(lib, "empty.zip", { "now.dat": "full" });
    await scanAndImport(lib);
    assert.equal((await outcomes(lib.ctx))["empty.zip"], "imported", "a replaced archive works");
  }));

test("AC-A3 without the 7-Zip tool only 7z and rar archives fail, naming SEVENZIP_PATH", () =>
  withImportLibrary(async (lib) => {
    for (const name of ["a.7z", "b.rar"]) await writeFile(await lib.inDownloads(name), name);
    await addZip(lib, "c.zip", { "c.dat": "c" });
    await scanAndImport(lib);
    const results = await outcomes(lib.ctx);
    assert.match(results["a.7z"] ?? "", /^failed: .*SEVENZIP_PATH/);
    assert.match(results["b.rar"] ?? "", /^failed: .*SEVENZIP_PATH/);
    assert.equal(results["c.zip"], "imported");
  }));

test("AC-I17 addresses and license files become evidence and never set the license", () =>
  withImportLibrary(async (lib) => {
    await addZip(lib, "pack.zip", {
      LICENSE: "Free to use.",
      "docs/license.txt": "See https://example.com/license and https://example.com/store.",
      "shop.url": "[InternetShortcut]\r\nURL=https://example.com/store\r\n",
      "oak.png": await makePng(8, 8),
    });
    await scanAndImport(lib);
    const evidence = await lib.ctx.db
      .selectFrom("license_evidence")
      .leftJoin("files", "files.id", "license_evidence.file_id")
      .select(["kind", "url", "rel_path", "license_id"])
      .orderBy("kind")
      .orderBy("rel_path")
      .orderBy("url")
      .execute();
    assert.deepEqual(
      evidence.map((row) => [row.kind, row.rel_path, row.url]),
      [
        ["license_file", "LICENSE", null],
        ["license_file", "docs/license.txt", null],
        ["url", "docs/license.txt", "https://example.com/license"],
        ["url", "docs/license.txt", "https://example.com/store"],
      ],
    );
    const [pack] = await packRows(lib.ctx);
    assert.deepEqual([pack?.license_id, pack?.license_state], [null, "unknown"]);
    assert.ok(evidence.every((row) => row.license_id === null));
  }));

const ADDRESS_WARNING =
  "Some web addresses were left out, because at most 50 are kept for one file and 500 for one pack.";

test("AC-I24 a pack keeps at most 500 addresses, with one warning for any number of cuts", () =>
  withImportLibrary(async (lib) => {
    const addresses = (file: number, count: number) =>
      Array.from({ length: count }, (_, n) => `https://example.com/${file}/${n}`).join("\n");
    const texts = (files: number, count: number): ZipEntries =>
      Object.fromEntries(
        Array.from({ length: files }, (_, n) => [`${files}-${n}.txt`, addresses(n, count)]),
      );
    await addZip(lib, "full.zip", texts(10, 50));
    await addZip(lib, "over.zip", texts(11, 50));
    await addZip(lib, "hostile.zip", texts(12, 3000));
    await scanAndImport(lib);
    for (const [path, warnings] of [
      ["full.zip", []],
      ["over.zip", [ADDRESS_WARNING]],
      ["hostile.zip", [ADDRESS_WARNING]],
    ] as const) {
      const { pack_id } = await archiveAt(lib.ctx, path);
      const evidence = await lib.ctx.db
        .selectFrom("license_evidence")
        .select("url")
        .where("pack_id", "=", pack_id ?? "")
        .execute();
      assert.equal(evidence.length, 500, path);
      assert.equal(new Set(evidence.map((row) => row.url)).size, 500, path);
      assert.deepEqual(await warningsOf(lib.ctx, path), warnings);
    }
  }));

test("AC-I24 a report holds at most 1,000 warnings, and says how many more there were", () =>
  withImportLibrary(async (lib) => {
    const broken = (count: number, data: string): ZipEntries =>
      Object.fromEntries(
        Array.from({ length: count }, (_, n) => [`${String(n).padStart(4, "0")}.png`, data]),
      );
    await addZip(lib, "full.zip", broken(1000, "broken"));
    await addZip(lib, "over.zip", broken(1003, "broken too"));
    await scanAndImport(lib);
    for (const [path, omitted] of [
      ["full.zip", 0],
      ["over.zip", 3],
    ] as const) {
      const { id, report } = await archiveAt(lib.ctx, path);
      const { warnings, omittedWarnings } = JSON.parse(report ?? "") as ImportReport;
      assert.deepEqual([warnings.length, omittedWarnings], [1000, omitted], path);
      assert.match(warnings[999] ?? "", /"0999\.png"/);
      const event = await lib.ctx.db
        .selectFrom("events")
        .select("payload")
        .where("type", "=", "pack.imported")
        .where("entity_id", "=", (await getImportTarget(lib.ctx, id)).packId)
        .executeTakeFirstOrThrow();
      assert.equal(JSON.parse(event.payload ?? "").warnings, 1000 + omitted);
    }
  }));

test("AC-D3 equal files in different packs stay separate rows", () =>
  withImportLibrary(async (lib) => {
    const shared = await makePng(8, 8);
    await addZip(lib, "a.zip", { "one.png": shared, "a.dat": "a" });
    await addZip(lib, "b.zip", { "two.png": shared, "b.dat": "b" });
    await scanAndImport(lib);
    const rows = (await fileRows(lib.ctx)).filter((row) => row.mime === "image/png");
    assert.equal(rows.length, 2);
    assert.equal(rows[0]?.sha256, rows[1]?.sha256);
    assert.notEqual(rows[0]?.pack_id, rows[1]?.pack_id);
  }));

test("AC-D5 no stored path holds a backslash, and every stored path still opens", () =>
  withImportLibrary(async (lib) => {
    await addZip(lib, "sub/pack.zip", { "deep/er/a.dat": "a", "b.dat": "bb" });
    if (process.platform !== "win32") {
      await writeZip(join(lib.config.downloadsDir, "odd\\name.zip"), { "b.dat": "b" });
    }
    await scanAndImport(lib);
    const archives = await archiveRows(lib.ctx);
    assert.ok(archives.every((row) => row.state === "imported"));
    const stored = [
      ...archives.map((row) => row.path),
      ...(await packRows(lib.ctx)).map((row) => row.root_path),
      ...(await fileRows(lib.ctx)).map((row) => row.rel_path),
    ];
    assert.ok(stored.includes("deep/er/a.dat"));
    assert.deepEqual(
      stored.filter((path) => path.includes("\\")),
      [],
    );
  }));

test("a pack's status is that of its least advanced asset that is not ignored", () =>
  withImportLibrary(async (lib) => {
    await addZip(lib, "pack.zip", { "a.dat": "a", "b.dat": "b", "c.txt": "c" });
    await scanAndImport(lib);
    const [a, b] = await assetRows(lib.ctx);
    const setStatus = async (id: string | undefined, status: string): Promise<string> => {
      await lib.ctx.db
        .updateTable("assets")
        .set({ status })
        .where("id", "=", id ?? "")
        .execute();
      const [pack] = await packRows(lib.ctx);
      await refreshPackStatus(lib.ctx, pack?.id ?? "");
      return (await packRows(lib.ctx))[0]?.status ?? "";
    };
    assert.equal(await setStatus(a?.id, "reviewed"), "imported");
    assert.equal(await setStatus(b?.id, "analyzed"), "analyzed");
    assert.equal(await setStatus(b?.id, "ignored"), "reviewed");
    assert.equal(await setStatus(a?.id, "ignored"), "ignored");
  }));

test("a pack of 8,500 files imports with one asset each", () =>
  withImportLibrary(async (lib) => {
    const count = 8500;
    await addZip(
      lib,
      "huge.zip",
      Object.fromEntries(
        Array.from({ length: count }, (_, n) => [`set${n % 50}/item ${n} of.dat`, `${n}`]),
      ),
    );
    await scanAndImport(lib);
    const archive = await archiveAt(lib.ctx, "huge.zip");
    assert.equal(archive.error, null);
    assert.deepEqual(JSON.parse(archive.report ?? ""), {
      files: count,
      assets: count,
      animations: 0,
      ignored: 0,
      warnings: [],
      omittedWarnings: 0,
      sidecar: null,
    });
    assert.equal((await fileRows(lib.ctx)).length, count);
    const assets = await assetRows(lib.ctx);
    assert.equal(assets.length, count);
    assert.equal(new Set(assets.map((row) => row.primary_file_id)).size, count);

    // A second version of it goes through the update check against all of those rows.
    await addZip(
      lib,
      "enormous.zip",
      Object.fromEntries(
        Array.from({ length: count }, (_, n) => [
          `set${n % 50}/item ${n} of.dat`,
          n === 0 ? "changed" : `${n}`,
        ]),
      ),
    );
    await scanAndImport(lib);
    assert.equal((await archiveAt(lib.ctx, "enormous.zip")).state, "held");
  }));

test("AC-I40 a folder pack says which sidecars in it were not applied, and how to use them", () =>
  withImportLibrary(async (lib) => {
    const add = async (folder: string, name: string) => {
      await addZip(lib, `${folder}/${name}.zip`, { [`${name}.dat`]: name });
      await writeSidecar(lib, `${folder}/${name}.zip`, sidecarJson({ name: `The ${name}` }));
    };
    await add("Assets", "barn");
    await add("Assets/more", "hill");
    await writeTree(await lib.inDownloads("Assets"), {
      "art/castle/wall.dat": "wall",
      "art/castle.satchel.json": JSON.stringify(sidecarJson({ name: "The castle" })),
      "list.txt": "What is in here.",
      // These belong to nothing that could be a pack.
      "list.txt.satchel.json": "{}",
      "gone.zip.satchel.json": "{}",
    });
    await scanAndImport(lib);
    assert.deepEqual(await warningsOf(lib.ctx, "Assets"), [
      'This folder is one pack, so 3 sidecars in it were not applied: "art/castle.satchel.json", "barn.zip.satchel.json", and "more/hill.zip.satchel.json". Put each archive or folder into downloads on its own, with its sidecar.',
    ]);
    const names = async () => (await packRows(lib.ctx)).map((pack) => pack.name);
    assert.deepEqual(await names(), ["Assets"]);

    // Both of what it says helps.
    const { downloadsDir } = lib.config;
    for (const end of ["", ".satchel.json"]) {
      await rename(
        join(downloadsDir, `Assets/barn.zip${end}`),
        join(downloadsDir, `barn.zip${end}`),
      );
    }
    await scanAndImport(lib);
    assert.ok((await names()).includes("The barn"));
    for (const path of ["list.txt", "list.txt.satchel.json"]) {
      await rm(join(downloadsDir, "Assets", path));
    }
    await rename(join(downloadsDir, "Assets"), join(downloadsDir, "Collection"));
    await scanAndImport(lib);
    for (const name of ["The castle", "The hill"]) {
      assert.ok((await names()).includes(name), name);
    }
  }));

test("AC-I40 many sidecars that were not applied give one warning with a few names", () =>
  withImportLibrary(async (lib) => {
    for (let n = 1; n <= 5; n += 1) {
      await addZip(lib, `Many/${n}.zip`, { "a.dat": `${n}` });
      await writeSidecar(lib, `Many/${n}.zip`, sidecarJson());
    }
    await writeTree(await lib.inDownloads("Many"), { "list.txt": "Five." });
    // A folder with a sidecar of its own is one pack too, also without a loose file.
    await addZip(lib, "Own/a.zip", { "b.dat": "b" });
    await writeSidecar(lib, "Own/a.zip", sidecarJson());
    await writeSidecar(lib, "Own", sidecarJson({ name: "Own" }));
    await writeTree(await lib.inDownloads("Plain"), { "a.dat": "a", "a.satchel.json": "{}" });
    await scanAndImport(lib);
    const [many, ...others] = await warningsOf(lib.ctx, "Many");
    assert.deepEqual(others, []);
    assert.match(
      many ?? "",
      /so 5 sidecars in it were not applied: "1\.zip\.satchel\.json", "2\.zip\.satchel\.json", "3\.zip\.satchel\.json", and 2 more\. /,
    );
    const [own] = await warningsOf(lib.ctx, "Own");
    assert.match(own ?? "", /so 1 sidecar in it was not applied: "a\.zip\.satchel\.json"\. /);
    assert.deepEqual(await warningsOf(lib.ctx, "Plain"), []);
  }));
