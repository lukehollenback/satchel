import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { runCli } from "../../src/cli.ts";
import { createContext, openDatabase } from "../../src/db/database.ts";
import { acquireLibraryLock, LibraryLockedError } from "../../src/db/library-lock.ts";
import { claimNextJob, enqueueJob } from "../../src/query/jobs.ts";
import { writeZip } from "../support/archives.ts";
import { archiveRows, fileRows, filesUnder, packRows } from "../support/importing.ts";
import { TEST_PERSON } from "../support/library.ts";
import { tempEnvironment } from "../support/workspace.ts";

const CLI = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
const LOCK_MODULE = new URL("../../src/db/library-lock.ts", import.meta.url).href;

interface Library {
  readonly root: string;
  readonly dataDir: string;
  readonly env: Record<string, string>;
}

async function withLibrary(run: (library: Library) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "satchel-lock-"));
  const dataDir = join(root, "data");
  try {
    await mkdir(join(root, "downloads"));
    await mkdir(dataDir);
    await mkdir(join(root, "tmp"));
    await run({
      root,
      dataDir,
      env: { LIBRARY_ROOT: root, DATA_DIR: dataDir, LICENSE_FETCH: "false" },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function kill(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const ended = once(child, "exit");
  child.kill("SIGKILL");
  await ended;
}

/** A separate process that takes the lock and keeps it until it is killed. */
async function holdLockElsewhere(dataDir: string): Promise<ChildProcess> {
  const script = `import { acquireLibraryLock } from ${JSON.stringify(LOCK_MODULE)};
    globalThis.lock = acquireLibraryLock(${JSON.stringify(dataDir)});
    process.stdout.write("held");
    setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const started = await Promise.race([
    once(child.stdout, "data").then(() => true),
    once(child, "exit").then(() => false),
  ]);
  assert.ok(started, "The other process could not take the lock.");
  return child;
}

async function cli(env: Record<string, string>, ...argv: string[]) {
  let output = "";
  const code = await runCli(argv, env, (text) => {
    output += text;
  });
  return { code, output };
}

async function inspect<T>(
  { dataDir }: Library,
  read: (ctx: ReturnType<typeof createContext>) => Promise<T>,
): Promise<T> {
  const db = await openDatabase(join(dataDir, "satchel.sqlite"));
  try {
    return await read(createContext(db, TEST_PERSON));
  } finally {
    await db.destroy();
  }
}

test("AC-A8 the lock is exclusive, and free again once released", () =>
  withLibrary(async ({ dataDir }) => {
    const lock = acquireLibraryLock(dataDir);
    assert.throws(() => acquireLibraryLock(dataDir), LibraryLockedError);
    lock.release();
    acquireLibraryLock(dataDir).release();
  }));

test("AC-A8 a command that changes the library does nothing while another process holds the lock", () =>
  withLibrary(async (library) => {
    await writeZip(join(library.root, "downloads", "a.zip"), { "a.dat": "a" });
    const jobId = await inspect(library, async (ctx) => {
      const id = await enqueueJob(ctx, "import-archive", { archiveId: "x" }, "x");
      await claimNextJob(ctx);
      return id;
    });
    const holder = await holdLockElsewhere(library.dataDir);
    try {
      for (const argv of [
        ["import"],
        ["retry", "x"],
        ["held", "import", "x"],
        ["held", "ignore", "x"],
        ["apply-sidecar", "x"],
      ]) {
        const { code, output } = await cli(library.env, ...argv);
        assert.equal(code, 1, argv.join(" "));
        assert.match(output, /[Aa]nother Satchel process is using/);
      }
      assert.equal((await cli(library.env, "status")).code, 0);
      await inspect(library, async (ctx) => {
        assert.equal((await archiveRows(ctx)).length, 0);
        const job = await ctx.db.selectFrom("jobs").selectAll().executeTakeFirstOrThrow();
        assert.deepEqual([job.id, job.state], [jobId, "running"], "its job was not requeued");
      });
    } finally {
      await kill(holder);
    }
    acquireLibraryLock(library.dataDir).release();
  }));

test(
  "AC-A8 of processes that ask at the same moment exactly one gets the lock",
  {
    timeout: 60_000,
  },
  () =>
    withLibrary(async ({ dataDir }) => {
      const script = `import { acquireLibraryLock } from ${JSON.stringify(LOCK_MODULE)};
      let lock = null;
      process.on("message", (message) => {
        if (message === "ask") {
          try { lock = acquireLibraryLock(${JSON.stringify(dataDir)}); } catch { lock = null; }
          process.send(lock !== null);
        } else {
          lock?.release();
          process.send("released");
        }
      });
      process.send("ready");`;
      const children = Array.from({ length: 4 }, () =>
        spawn(process.execPath, ["--input-type=module", "-e", script], {
          stdio: ["ignore", "inherit", "inherit", "ipc"],
        }),
      );
      const replies = (): Promise<unknown[]> =>
        Promise.all(children.map(async (child) => (await once(child, "message"))[0]));
      const askAll = (message: string): Promise<unknown[]> => {
        const answers = replies();
        for (const child of children) child.send(message);
        return answers;
      };
      try {
        await replies();
        for (let round = 1; round <= 10; round += 1) {
          const winners = (await askAll("ask")).filter((answer) => answer === true);
          assert.equal(winners.length, 1, `Round ${round} had ${winners.length} winners.`);
          await askAll("release");
        }
      } finally {
        await Promise.all(children.map(kill));
      }
    }),
);

const FILES = 3000;

async function addBigPack({ root }: Library): Promise<void> {
  const entries = Array.from({ length: FILES }, (_, n) => [`s${n % 9}/a${n}b.dat`, `${n}`]);
  await writeZip(join(root, "downloads", "big.zip"), Object.fromEntries(entries));
}

async function assertBigPackIsWhole(library: Library): Promise<void> {
  await inspect(library, async (ctx) => {
    assert.deepEqual(
      (await archiveRows(ctx)).map((row) => row.state),
      ["imported"],
    );
    assert.deepEqual(
      (await packRows(ctx)).map((row) => row.root_path),
      ["unsorted/big"],
    );
    const onDisk = await filesUnder(join(library.root, "unsorted/big"));
    assert.equal(onDisk.length, FILES);
    assert.deepEqual((await fileRows(ctx)).map((row) => row.rel_path).sort(), onDisk);
  });
}

/** Runs the real program. A killed one leaves its scratch folder where the test cleans up. */
function startCli({ root, env }: Library, command: string) {
  const child = spawn(process.execPath, [CLI, command], {
    env: { ...process.env, ...env, ...tempEnvironment(join(root, "tmp")) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (text) => {
    output += text;
  });
  child.stderr.on("data", (text) => {
    output += text;
  });
  const done = once(child, "close").then(([code]) => ({ code: code as number | null, output }));
  return { child, done };
}

const startImport = (library: Library) => startCli(library, "import");

/** Each file of the big pack is flushed, which takes a busy disk a minute. */
const BIG_PACK_TIMEOUT = { timeout: 180_000 };

test("AC-A8 two imports started together record one complete pack", BIG_PACK_TIMEOUT, () =>
  withLibrary(async (library) => {
    await addBigPack(library);
    const results = await Promise.all([startImport(library).done, startImport(library).done]);
    assert.ok(results.some((result) => result.code === 0));
    for (const { code, output } of results) {
      if (code !== 0) assert.match(output, /[Aa]nother Satchel process is using/);
    }
    await assertBigPackIsWhole(library);
  }),
);

test(
  "AC-A8 AC-A4 a killed import releases the lock, and the next one finishes its work",
  BIG_PACK_TIMEOUT,
  () =>
    withLibrary(async (library) => {
      await addBigPack(library);
      const { child, done } = startImport(library);
      const temp = join(library.root, ".satchel-tmp");
      // Extraction has begun once files appear, and thousands are still to come.
      while ((await filesUnder(temp)).length === 0) {
        assert.equal(child.exitCode, null, "The import ended before it could be killed.");
      }
      await kill(child);
      await done;
      const { code, output } = await startImport(library).done;
      assert.equal(code, 0, output);
      await assertBigPackIsWhole(library);
      assert.deepEqual(await filesUnder(temp), []);
    }),
);

test("AC-A8 asking for the status during an import disturbs nothing", { timeout: 60_000 }, () =>
  withLibrary(async (library) => {
    const count = 60;
    for (let n = 0; n < count; n += 1) {
      const entries = { [`a${n}.dat`]: `${n}`, [`b${n}.dat`]: "x".repeat(n + 1) };
      await writeZip(join(library.root, "downloads", `pack${n}x.zip`), entries);
    }
    const { child, done } = startImport(library);
    let asked = 0;
    const keepAsking = async (): Promise<void> => {
      while (child.exitCode === null) {
        const { code, output } = await startCli(library, "status").done;
        assert.equal(code, 0, output);
        asked += 1;
      }
    };
    await Promise.all([keepAsking(), keepAsking(), keepAsking()]);
    const { code, output } = await done;
    assert.equal(code, 0, output);
    assert.ok(asked > 10, `The status was asked for only ${asked} times.`);
    await inspect(library, async (ctx) => {
      const archives = await archiveRows(ctx);
      assert.deepEqual([...new Set(archives.map((row) => row.state))], ["imported"]);
      assert.equal(archives.length, count);
      const jobs = await ctx.db.selectFrom("jobs").select("state").distinct().execute();
      assert.deepEqual(jobs, [{ state: "done" }]);
    });
  }),
);

test("AC-A8 an import can start together with status on a new library", { timeout: 60_000 }, () =>
  withLibrary(async (library) => {
    for (let round = 1; round <= 6; round += 1) {
      await rm(library.dataDir, { recursive: true, force: true });
      const commands = ["status", "import", "status"];
      const results = await Promise.all(commands.map((command) => startCli(library, command).done));
      for (const [n, { code, output }] of results.entries()) {
        assert.equal(code, 0, `Round ${round}, ${commands[n]}: ${output}`);
      }
    }
  }),
);
