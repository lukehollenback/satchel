import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import Database from "better-sqlite3";
import { Kysely, SqliteDialect, sql } from "kysely";
import { Migrator } from "kysely/migration";

import { runCli } from "../src/cli.ts";
import { openDatabase } from "../src/db/database.ts";
import { acquireLibraryLock } from "../src/db/library-lock.ts";
import { initialMigration } from "../src/db/migrations/0001-initial.ts";
import type { DatabaseSchema } from "../src/db/schema.ts";
import { allowReading, CAN_DENY_READING, denyReading } from "./support/access.ts";
import { markZipEncrypted, writeZip } from "./support/archives.ts";
import { sidecarJson } from "./support/sidecars.ts";

type Run = (...argv: string[]) => Promise<{ readonly code: number; readonly output: string }>;

interface CliLibrary {
  readonly root: string;
  readonly run: Run;
  /** Runs commands with some settings changed. */
  readonly runWith: (changes: Record<string, string>) => Run;
}

async function withCli(work: (cli: CliLibrary) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "satchel-cli-"));
  const env = { LIBRARY_ROOT: root, DATA_DIR: join(root, "data"), LICENSE_FETCH: "false" };
  try {
    for (const folder of ["new", "more"]) {
      await mkdir(join(root, "downloads", folder), { recursive: true });
    }
    const runWith =
      (changes: Record<string, string>): Run =>
      async (...argv) => {
        let output = "";
        const code = await runCli(argv, { ...env, ...changes }, (text) => {
          output += text;
        });
        return { code, output };
      };
    await work({ root, run: runWith({}), runWith });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** Runs the program itself with an output that is closed before it prints anything. */
async function runUnread(
  root: string,
  command: string,
): Promise<{ readonly code: number | null; readonly errors: string }> {
  const cli = join(import.meta.dirname, "..", "src", "cli.ts");
  const child = spawn(process.execPath, [cli, command], {
    env: {
      ...process.env,
      LIBRARY_ROOT: root,
      DATA_DIR: join(root, "data"),
      LICENSE_FETCH: "false",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.destroy();
  let errors = "";
  child.stderr.setEncoding("utf8").on("data", (text: string) => {
    errors += text;
  });
  const [code] = (await once(child, "close")) as [number | null];
  return { code, errors };
}

/** The id the status output prints for a path. */
function idOf(output: string, path: string): string {
  const line = output.split("\n").find((text) => text.includes(path));
  const id = /[0-9A-HJKMNP-TV-Z]{26}/.exec(line ?? "")?.[0];
  assert.ok(id, `No id for ${path} in:\n${output}`);
  return id;
}

// Each import waits two seconds for new files to settle, so these tests share the wait.
test("the command line", { concurrency: true }, async (t) => {
  await Promise.all([
    t.test("AC-U53 import first finishes an upload that was cut off", () =>
      withCli(async ({ root, run }) => {
        const id = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
        const ready = join(root, "downloads", `.satchel-upload-${id}`);
        await mkdir(ready);
        await writeZip(join(ready, "forest.zip"), { "a.dat": "a" });
        const name = "Great Forest";
        const sidecar = JSON.stringify(sidecarJson({ name }));
        await writeFile(join(ready, "forest.zip.satchel.json"), sidecar);
        await mkdir(join(root, ".satchel-tmp", "uploads", id), { recursive: true });

        await run("status");
        assert.equal((await readdir(ready)).length, 2, "Status changes nothing.");
        const { code, output } = await run("import");
        assert.equal(code, 0, output);
        assert.match(output, /cut off while it was added, and is complete now → forest\.zip/);
        assert.match(output, /1 imported/);
        assert.ok((await readdir(join(root, "unsorted"))).includes("great-forest"));
        const names = await readdir(join(root, "downloads"));
        assert.deepEqual(names.sort(), ["forest.zip", "forest.zip.satchel.json", "more", "new"]);
        assert.deepEqual(await readdir(join(root, ".satchel-tmp")), []);
      }),
    ),
    t.test("AC-S29 export writes the sidecars, and says which packs were left out and why", () =>
      withCli(async ({ root, run }) => {
        const at = (path: string) => join(root, "downloads", path);
        const none = await run("export");
        assert.deepEqual(none, {
          code: 0,
          output: "Export → 0 written, 0 unchanged, 0 left out, 0 originals kept.\n",
        });
        await writeZip(at("forest.zip"), { "oak.dat": "oak" });
        await writeFile(
          at("forest.zip.satchel.json"),
          JSON.stringify(sidecarJson({ name: "Forest" })),
        );
        await writeZip(at("ocean.zip"), { "fish.dat": "fish" });
        assert.equal((await run("import")).code, 0);
        const first = await run("export");
        assert.deepEqual(first, {
          code: 0,
          output: "Export → 2 written, 0 unchanged, 0 left out, 1 original kept.\n",
        });
        assert.match(await readFile(at("forest.zip.satchel.json"), "utf8"), /"complete":true/);

        await rm(at("forest.zip"));
        const second = await run("export");
        assert.equal(second.code, 1);
        assert.match(
          second.output,
          /^Export → 0 written, 1 unchanged, 1 left out, 0 originals kept\.$/m,
        );
        assert.match(second.output, /^ {2}Forest → Its archive is not in the downloads folder/m);
        assert.equal((await run("export", "forest")).code, 2);
      }),
    ),
    t.test("AC-I9 AC-D3 import, status, held and retry work through a whole library", () =>
      withCli(async ({ root, run }) => {
        const at = (path: string) => join(root, "downloads", path);
        await writeZip(at("forest.zip"), { "a.dat": "same", "b.txt": "b" });
        await writeZip(at("ocean.zip"), { "z.dat": "same", "c.dat": "c" });
        await writeFile(at("broken.zip"), "not a zip");
        await writeFile(at("loose.txt"), "loose");

        const first = await run("import");
        assert.equal(first.code, 1);
        assert.match(first.output, /3 queued/);
        assert.match(first.output, /2 imported/);
        assert.match(first.output, /1 failed/);
        assert.match(first.output, /broken\.zip/);
        assert.match(first.output, /loose\.txt/);

        const status = await run("status");
        assert.equal(status.code, 0);
        assert.match(status.output, /Duplicate files → 2/);
        assert.match(status.output, /imported 2/);
        const broken = idOf(status.output, "broken.zip");

        await writeZip(at("new/forest.zip"), { "d.dat": "d" });
        await writeZip(at("more/forest.zip"), { "e.dat": "e" });
        const second = await run("import");
        assert.equal(second.code, 0, "an old failure does not fail a new run");
        assert.match(second.output, /2 held/);

        const held = await run("status");
        const one = idOf(held.output, "new/forest.zip");
        const two = idOf(held.output, "more/forest.zip");
        const released = await run("held", "import", one);
        assert.equal(released.code, 0);
        assert.match(released.output, /1 imported/);
        assert.equal((await run("held", "ignore", two)).code, 0);

        const twice = await run("held", "ignore", two);
        assert.equal(twice.code, 1);
        assert.match(twice.output, /not held/);

        const retried = await run("retry", broken);
        assert.equal(retried.code, 1, "it is still broken");
        assert.match(retried.output, /broken\.zip/);
        const wrong = await run("retry", one);
        assert.equal(wrong.code, 1);
        assert.match(wrong.output, /not failed/);
      }),
    ),

    t.test("AC-S6 sidecars are reported, listed when they changed, and applied on request", () =>
      withCli(async ({ root, run }) => {
        const at = (path: string) => join(root, "downloads", path);
        const write = (path: string, content: unknown) =>
          writeFile(at(`${path}.satchel.json`), JSON.stringify(content));
        const evil = "evil\u001b]0;title\u0007\u202e";
        const entries = [
          { files: ["a.dat"], name: "First" },
          { files: [`${evil}.dat`] },
          ...Array.from({ length: 30 }, (_, n) => ({ files: [`gone-${n}.dat`] })),
        ];
        await writeZip(at("forest.zip"), { "a.dat": "a" });
        await writeZip(at("ocean.zip"), { "b.dat": "b" });
        await write("forest.zip", sidecarJson({}, entries));
        await write("ocean.zip", sidecarJson({ status: "great" }));
        const first = await run("import");
        assert.equal(first.code, 0);
        assert.match(first.output, /Sidecars → 1 applied, 1 entries matched, 0 ignored/);
        assert.match(first.output, /forest\.zip → evil.*\.dat/);
        assert.match(first.output, /forest\.zip → 11 more/, "A long list is cut short.");
        assert.match(first.output, /not be used:\n.*ocean\.zip.*pack\.status/);
        assert.doesNotMatch(first.output.replaceAll("\n", ""), /[\p{Cc}\u202e]/u);

        const license = { name: "MIT", terms: { modification: { value: "no" } } };
        await write("forest.zip", sidecarJson({ name: "Renamed", license }));
        await write("ocean.zip", sidecarJson({ name: "Ocean" }));
        const second = await run("import");
        assert.equal(second.code, 0);
        assert.match(second.output, /Sidecars → 1 applied/);
        assert.match(second.output, /changed.*:\n.*forest\.zip/);
        const status = await run("status");
        assert.match(status.output, /changed.*:\n.*forest\.zip/);
        assert.doesNotMatch(status.output, /not be used/);

        const id = idOf(status.output, "forest.zip");
        const wrong = await run("apply-sidecar", id, "missing");
        assert.equal(wrong.code, 1);
        assert.match((await run("status")).output, /changed/, "All or nothing.");
        const applied = await run("apply-sidecar", id);
        assert.equal(applied.code, 0);
        assert.match(applied.output, /Sidecars → 1 applied/);
        assert.match(applied.output, /"MIT License" keeps "modification" as "yes"/);
        assert.doesNotMatch((await run("status")).output, /changed/);

        const unchanged = await run("apply-sidecar", id);
        assert.equal(unchanged.code, 0);
        assert.match(unchanged.output, /did not change.*nothing was applied:\n.*forest\.zip/);
        assert.doesNotMatch(unchanged.output, /Sidecars → /);

        await write("forest.zip", "nonsense");
        const broken = await run("apply-sidecar", id);
        assert.equal(broken.code, 1);
        assert.match(broken.output, /Failed:\n.*forest\.zip/);
        assert.match((await run("status")).output, /not be used:\n.*forest\.zip/);
      }),
    ),

    t.test("AC-A13 warnings are printed below their archive, and all of them by status", () =>
      withCli(async ({ root, run }) => {
        const evil = "evil\u001b]0;title\u0007\u202e";
        const names = Array.from({ length: 24 }, (_, n) => `${String(n).padStart(2, "0")}.gltf`);
        const entries = [...names, `${evil}.gltf`].map((name) => [name, "not a model"]);
        const downloads = join(root, "downloads");
        await writeZip(join(downloads, "many.zip"), Object.fromEntries(entries));
        await writeZip(join(downloads, "fine.zip"), { "a.dat": "a" });
        await writeFile(join(downloads, "broken.zip"), "not a zip");
        const { output } = await run("import");
        const list = /^Warnings of \S+ many\.zip:\n((?: {2}.*\n)+)/m.exec(output)?.[1] ?? "";
        const printed = list.trimEnd().split("\n");
        assert.equal(printed.length, 21, output);
        assert.match(printed[0] ?? "", /00\.gltf/);
        assert.match(printed[20] ?? "", /^ {2}5 more, see satchel status [0-9A-Z]{26}$/);
        assert.doesNotMatch(output, /Warnings of \S+ fine\.zip/);

        const status = await run("status", idOf(output, "many.zip"));
        assert.equal(status.code, 0);
        assert.match(status.output, /^Path → many\.zip$/m);
        assert.match(status.output, /^State → imported$/m);
        assert.match(status.output, /^Pack → "Many" in unsorted\/many$/m);
        assert.match(status.output, /^Contents → 25 files, 25 assets, .* 25 warnings\.$/m);
        for (const name of [...names, "evil"]) assert.ok(status.output.includes(name), name);
        assert.doesNotMatch(status.output, /more/);
        assert.doesNotMatch(status.output.replaceAll("\n", ""), /[\p{Cc}\u202e]/u);

        const broken = await run("status", idOf(output, "broken.zip"));
        assert.match(broken.output, /^State → failed$/m);
        assert.match(broken.output, /^Reason → .*not/m);
        assert.doesNotMatch(broken.output, /satchel-tmp/, "a pack without a folder names none");
        const unknown = await run("status", "missing");
        assert.deepEqual(unknown, { code: 1, output: 'The archive "missing" does not exist.\n' });
      }),
    ),

    t.test("AC-I24 warnings that a report left out are counted, and their line is not", () =>
      withCli(async ({ root, run }) => {
        const broken = Array.from({ length: 1003 }, (_, n) => [`${n}.png`, "broken"]);
        await writeZip(join(root, "downloads", "many.zip"), Object.fromEntries(broken));
        const { output } = await run("import");
        assert.match(output, /^Contents → 1003 files, .* 1003 warnings\.$/m);
        assert.match(output, /^ {2}983 more, see satchel status [0-9A-Z]{26}$/m);
        const status = await run("status", idOf(output, "many.zip"));
        assert.match(status.output, /^Contents → 1003 files, .* 1003 warnings\.$/m);
        assert.equal(status.output.match(/^ {2}.*\.png/gm)?.length, 1000);
        assert.match(status.output, /^ {2}3 more warnings were left out\.$/m);
      }),
    ),

    t.test(
      "AC-A13 a held archive names the pack it may update, and an ignored one can return",
      () =>
        withCli(async ({ root, run }) => {
          const at = (path: string) => join(root, "downloads", path);
          await writeZip(at("forest.zip"), { "a.dat": "a" });
          await run("import");
          await writeZip(at("new/forest.zip"), { "b.dat": "b" });
          const { output } = await run("import");
          const held =
            /^Held as possible updates:\n {2}\S+ new\/forest\.zip → may update "Forest", 0 of 1 files are the same$/m;
          assert.match(output, held);
          assert.match(output, /satchel held import <id>.*satchel held ignore <id>/);
          assert.match((await run("status")).output, held);
          const id = idOf(output, "new/forest.zip");
          assert.match((await run("status", id)).output, /^May update → "Forest"$/m);

          await run("held", "ignore", id);
          const ignored = await run("status");
          assert.match(ignored.output, /^Ignored:\n {2}\S+ new\/forest\.zip$/m);
          assert.equal(idOf(ignored.output, "new/forest.zip"), id);
          const released = await run("held", "import", id);
          assert.equal(released.code, 0);
          assert.match(released.output, /1 imported, 0 held/);
          const after = await run("status");
          assert.match(after.output, /^Packs → imported 2$/m);
          assert.doesNotMatch(after.output, /Ignored:/);
        }),
    ),

    t.test("retry --all tries every failed archive again", () =>
      withCli(async ({ root, run }) => {
        const at = (path: string) => join(root, "downloads", path);
        await writeFile(at("one.zip"), "not a zip");
        await writeFile(at("two.zip"), "not a zip either");
        await writeZip(at("fine.zip"), { "a.dat": "a" });
        await run("import");
        const { code, output } = await run("retry", "--all");
        assert.equal(code, 1);
        assert.match(output, /0 imported, 0 held as possible updates, 2 failed/);
        await Promise.all([rm(at("one.zip")), rm(at("two.zip"))]);
        await writeZip(at("one.zip"), { "b.dat": "b" });
        await writeZip(at("two.zip"), { "c.dat": "c" });
        await run("import");
        const none = await run("retry", "--all");
        assert.deepEqual(none, { code: 0, output: "Nothing has failed.\n" });
      }),
    ),

    t.test("AC-A14 status looks into downloads itself, changes nothing, and needs no lock", () =>
      withCli(async ({ root, run, runWith }) => {
        const at = (path: string) => join(root, "downloads", path);
        await writeFile(at("early.txt"), "loose");
        const early = await run("status");
        assert.match(early.output, /^Nothing has been imported yet\.\nLoose files.*:\n {2}early/);
        await mkdir(at("set"));
        await writeZip(at("set/forest.zip"), { "a.dat": "a" });
        await run("import");
        await writeFile(at("set/readme.txt"), "loose");
        await mkdir(at("locked"));
        const database = join(root, "data", "satchel.sqlite");
        const before = await readFile(database);
        const lock = acquireLibraryLock(join(root, "data"));
        try {
          const { code, output } = await run("status");
          assert.equal(code, 0);
          assert.match(output, /imported 1/);
          assert.match(
            output,
            /^Loose files, not imported:\n {2}early\.txt\n {2}set\/readme\.txt$/m,
          );
          if (CAN_DENY_READING) {
            denyReading(at("locked"));
            const locked = await run("status");
            assert.match(locked.output, /could not be read in downloads:\n {2}locked$/m);
          }
        } finally {
          lock.release();
          allowReading(at("locked"));
        }
        assert.deepEqual(await readFile(database), before);

        const unmounted = runWith({ LIBRARY_ROOT: join(root, "unmounted") });
        for (const [look, why] of [
          [unmounted, /LIBRARY_ROOT.*does not exist or is not mounted/],
          [run, /downloads" does not exist/],
        ] as const) {
          if (look === run) await rename(at(""), join(root, "moved"));
          const { code, output } = await look("status");
          assert.equal(code, 0);
          assert.match(output, why);
          assert.match(output, /^Archives → imported 1$/m);
          assert.doesNotMatch(output, /Loose files/);
        }
      }),
    ),

    t.test("AC-A20 a sidecar without its archive is listed as waiting, and then applied", () =>
      withCli(async ({ root, run }) => {
        const at = (path: string) => join(root, "downloads", path);
        const sidecar = JSON.stringify(sidecarJson({ name: "Forest Tiles" }));
        await writeFile(at("forest.zip.satchel.json"), sidecar);
        await writeFile(at("notes.txt"), "loose");
        const waiting =
          /^Loose files, not imported:\n {2}notes\.txt\nSidecars that wait for their archive:\n {2}forest\.zip\.satchel\.json$/m;
        assert.match((await run("status")).output, waiting);
        assert.match((await run("import")).output, waiting);
        await writeZip(at("forest.zip"), { "a.dat": "a" });
        const arrived = await run("import");
        assert.match(arrived.output, /Sidecars → 1 applied/);
        assert.doesNotMatch(arrived.output, /wait for their archive/);
        assert.doesNotMatch((await run("status")).output, /wait for their archive/);
      }),
    ),

    t.test("AC-A21 a command whose output nobody reads does its work and ends quietly", () =>
      withCli(async ({ root, run }) => {
        await writeZip(join(root, "downloads", "forest.zip"), { "a.dat": "a" });
        assert.deepEqual(await runUnread(root, "import"), { code: 0, errors: "" });
        assert.match((await run("status")).output, /^Archives → imported 1$/m);
        assert.deepEqual(await runUnread(root, "status"), { code: 0, errors: "" });
      }),
    ),

    t.test("AC-I29 a start removes the folder of a killed 7z import, and status does not", () =>
      withCli(async ({ root, run }) => {
        const folder = await mkdtemp(join(tmpdir(), "satchel-7z-"));
        try {
          await symlink(join(root, "downloads", "a.7z"), join(folder, "input.7z"), "file");
          await run("status");
          assert.deepEqual(await readdir(folder), ["input.7z"]);
          assert.equal((await run("retry", "--all")).code, 0);
          await assert.rejects(readdir(folder), { code: "ENOENT" });
        } finally {
          await rm(folder, { recursive: true, force: true });
        }
      }),
    ),

    t.test("a fatal runner error is reported and exits 1", () =>
      withCli(async ({ root, run }) => {
        await mkdir(join(root, "data"));
        const db = await openDatabase(join(root, "data", "satchel.sqlite"));
        await sql`CREATE TRIGGER broken_jobs BEFORE UPDATE ON jobs WHEN NEW.state = 'done'
          BEGIN SELECT RAISE(ABORT, 'Injected failure.'); END`.execute(db);
        await db.destroy();
        await writeZip(join(root, "downloads", "a.zip"), { "a.dat": "a" });
        const { code, output } = await run("import");
        assert.equal(code, 1);
        assert.match(output, /job runner stopped.*Injected failure/);
      }),
    ),

    t.test("status on a new library says so, exits 0 and creates nothing", () =>
      withCli(async ({ root, run }) => {
        const expected = { code: 0, output: "Nothing has been imported yet.\n" };
        const before = await readdir(root);
        assert.deepEqual(await run("status"), expected);
        assert.deepEqual(await readdir(root), before);
        await mkdir(join(root, "data"));
        assert.deepEqual(await run("status"), expected);
        assert.deepEqual(await readdir(join(root, "data")), []);
      }),
    ),

    t.test("a wrong command prints the usage and exits 2", () =>
      withCli(async ({ run }) => {
        for (const argv of [
          [],
          ["explode"],
          ["import", "extra"],
          ["held"],
          ["held", "import"],
          ["held", "burn", "x"],
          ["retry"],
          ["retry", "--all", "x"],
          ["import", "--all"],
          ["status", "x", "y"],
          ["apply-sidecar"],
          ["status", "--loud"],
        ]) {
          const { code, output } = await run(...argv);
          assert.equal(code, 2, argv.join(" "));
          assert.match(output, /Usage/);
        }
      }),
    ),
  ]);
});

test("AC-A1 a missing LIBRARY_ROOT is named and exits 1", async () => {
  let output = "";
  const code = await runCli(["status"], {}, (text) => {
    output += text;
  });
  assert.equal(code, 1);
  assert.match(output, /LIBRARY_ROOT/);
});

test("AC-A10 status says that a library of an older version has to be updated first", () =>
  withCli(async ({ root, run }) => {
    await mkdir(join(root, "data"));
    const file = join(root, "data", "satchel.sqlite");
    const older = new Kysely<DatabaseSchema>({
      dialect: new SqliteDialect({ database: new Database(file) }),
    });
    const migrator = new Migrator({
      db: older,
      provider: { getMigrations: async () => ({ "0001-initial": initialMigration }) },
    });
    const { error } = await migrator.migrateToLatest();
    await older.destroy();
    assert.equal(error, undefined);
    const before = await readFile(file);
    const { code, output } = await run("status");
    assert.equal(code, 1);
    assert.match(output, /^.*older version of Satchel.*satchel import.*\n$/);
    assert.deepEqual(await readFile(file), before);

    assert.equal((await run("import")).code, 0);
    assert.equal((await run("status")).code, 0);
  }));

test("AC-A10 a library from a newer version is refused with a sentence that says so", () =>
  withCli(async ({ root, run }) => {
    await mkdir(join(root, "data"));
    const db = await openDatabase(join(root, "data", "satchel.sqlite"));
    await sql`INSERT INTO kysely_migration (name, timestamp)
      VALUES ('9999-from-the-future', '2100-01-01T00:00:00.000Z')`.execute(db);
    await db.destroy();
    for (const command of ["import", "status"]) {
      const { code, output } = await run(command);
      assert.equal(code, 1, command);
      assert.match(output, /^.*made by a newer version of Satchel.*\n$/, command);
    }
  }));

test("text from an archive cannot control the terminal", () =>
  withCli(async ({ root, run }) => {
    const name = "evil\u001b]0;title\u0007\u202e";
    await writeZip(join(root, "downloads", "bad.zip"), { [`${name}.dat`]: "x" });
    await markZipEncrypted(join(root, "downloads", "bad.zip"));
    // Windows allows no control characters in a file name, only the one that reverses text.
    const onDisk = process.platform === "win32" ? "evil\u202e" : name;
    await writeFile(join(root, "downloads", `${onDisk}.txt`), "loose");
    await writeFile(join(root, "downloads", `${onDisk}.zip`), "not a zip");
    for (const command of ["import", "status"]) {
      const { output } = await run(command);
      assert.match(output, /evil.*\.dat" is password protected/);
      const allowed = output.replaceAll("\n", "");
      assert.doesNotMatch(allowed, /[\p{Cc}\u202e]/u, command);
    }
  }));

test("an archive whose job runs again after its commit is counted once", () =>
  withCli(async ({ root, run }) => {
    await writeZip(join(root, "downloads", "a.zip"), { "a.dat": "a" });
    await run("import");
    const db = await openDatabase(join(root, "data", "satchel.sqlite"));
    for (const id of ["1", "2"]) {
      await sql`INSERT INTO jobs (id, type, payload, created_at, created_by, updated_at, updated_by)
        SELECT ${id}, type, payload, created_at, created_by, updated_at, updated_by
        FROM jobs LIMIT 1`.execute(db);
    }
    await db.destroy();
    assert.match((await run("import")).output, /1 imported/);
  }));
