import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { sql } from "kysely";

import { runCli } from "../src/cli.ts";
import { openDatabase } from "../src/db/database.ts";
import { markZipEncrypted, writeZip } from "./support/archives.ts";
import { sidecarJson } from "./support/sidecars.ts";

interface CliLibrary {
  readonly root: string;
  readonly run: (...argv: string[]) => Promise<{ readonly code: number; readonly output: string }>;
}

async function withCli(work: (cli: CliLibrary) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "satchel-cli-"));
  const env = { LIBRARY_ROOT: root, DATA_DIR: join(root, "data") };
  try {
    for (const folder of ["new", "more"]) {
      await mkdir(join(root, "downloads", folder), { recursive: true });
    }
    await work({
      root,
      run: async (...argv) => {
        let output = "";
        const code = await runCli(argv, env, (text) => {
          output += text;
        });
        return { code, output };
      },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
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
    await writeFile(join(root, "downloads", `${name}.txt`), "loose");
    await writeFile(join(root, "downloads", `${name}.zip`), "not a zip");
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
