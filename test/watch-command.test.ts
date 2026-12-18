import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";

import { runCli } from "../src/cli.ts";
import { createImportHandlers } from "../src/import/import-archive.ts";
import { countArchivesByState, IMPORT_JOB } from "../src/query/archives.ts";
import { type ProcessSignals, type WatchOptions, watchCommand } from "../src/watch-command.ts";
import type { WatchFolder } from "../src/watcher.ts";
import { allowReading, CAN_DENY_READING, denyReading } from "./support/access.ts";
import { writeZip, type ZipEntries } from "./support/archives.ts";
import { deferred } from "./support/deferred.ts";
import { type ImportLibrary, openImportLibrary, packRows } from "./support/importing.ts";
import { openTestLibrary } from "./support/library.ts";
import { sidecarJson, writeSidecar } from "./support/sidecars.ts";

const TEST_TIMEOUT = { timeout: 10_000 };
/**
 * Short, so a test never waits for the real times, which are seconds and minutes. The debounce is
 * also the time of the second scan after startup, which finds what arrived while the system
 * dropped events, so it is longer than the first moments after a watch opens, and a test that
 * writes in them is served by that scan.
 */
const FAST: WatchOptions = { settleMs: 0, debounceMs: 250, rescanMs: 60_000, retryMs: 10 };

/** What the command printed, with a way to wait for a line instead of for a time. */
class Output {
  readonly lines: string[] = [];
  #waiters: { readonly pattern: RegExp; readonly count: number; readonly resolve: () => void }[] =
    [];

  readonly line = (text: string): void => {
    this.lines.push(text);
    this.#waiters = this.#waiters.filter(({ pattern, count, resolve }) => {
      if (this.matching(pattern).length < count) return true;
      resolve();
      return false;
    });
  };

  /** Resolves when a line matches, also when it was printed already. */
  waitFor(pattern: RegExp): Promise<void> {
    return this.waitForCount(pattern, 1);
  }

  /** Resolves when this many lines match, counting those printed already. */
  waitForCount(pattern: RegExp, count: number): Promise<void> {
    if (this.matching(pattern).length >= count) return Promise.resolve();
    const waiting = deferred();
    this.#waiters.push({ pattern, count, resolve: waiting.resolve });
    return waiting.promise;
  }

  matching(pattern: RegExp): string[] {
    return this.lines.filter((text) => pattern.test(text));
  }
}

class FakeSignals implements ProcessSignals {
  readonly exits: number[] = [];
  #listeners = new Set<() => void>();
  on(_signal: string, listener: () => void): void {
    this.#listeners.add(listener);
  }
  off(_signal: string, listener: () => void): void {
    this.#listeners.delete(listener);
  }
  exit(code: number): void {
    this.exits.push(code);
  }
  /** Sends a signal, and tells whether anything was listening. */
  send(): boolean {
    const listeners = [...this.#listeners];
    for (const listener of listeners) listener();
    return listeners.length > 0;
  }
}

interface Watching {
  readonly lib: ImportLibrary;
  readonly output: Output;
  readonly signals: FakeSignals;
  readonly done: Promise<number>;
}

interface WatchSetup {
  readonly options?: (lib: ImportLibrary) => Partial<WatchOptions>;
  /** Undoes what would keep the command from ending, or its library from being removed. */
  readonly release?: () => void;
}

/**
 * Starts the command on a library. It ends in `t.after()`, which also runs when the test times
 * out, so that no watcher outlives its test and keeps the process alive.
 */
async function withWatch(
  t: TestContext,
  run: (watching: Watching) => Promise<void>,
  setup: WatchSetup = {},
): Promise<void> {
  const lib = await openImportLibrary();
  const output = new Output();
  const signals = new FakeSignals();
  const done = watchCommand(
    { ctx: lib.ctx, config: lib.config, line: output.line, readPage: null },
    { ...FAST, signals, ...setup.options?.(lib) },
  );
  let finished = false;
  t.after(async () => {
    // What the command printed is the first thing to look at when a test did not pass.
    if (!finished) console.error(`Output of "${t.name}":\n${output.lines.join("\n")}`);
    setup.release?.();
    signals.send();
    await done;
    await lib.close();
  });
  await output.waitFor(/^Watching/);
  await run({ lib, output, signals, done });
  finished = true;
}

/**
 * Puts an archive into `downloads/` the way a finished copy does. It is written beside the
 * library and renamed in, so a scan never finds half of it, whatever the settle time is.
 */
async function arrive(lib: ImportLibrary, path: string, entries: ZipEntries): Promise<void> {
  const staging = join(dirname(lib.config.libraryRoot), "staging", path.replaceAll("/", "-"));
  await mkdir(dirname(staging), { recursive: true });
  await writeZip(staging, entries);
  await rename(staging, await lib.inDownloads(path));
}

test("the watch command", { concurrency: true }, async (t) => {
  await t.test(
    "AC-A11 imports what arrives, one line for each archive, and stops on a signal",
    TEST_TIMEOUT,
    (t) =>
      withWatch(t, async ({ lib, output, signals, done }) => {
        await arrive(lib, "forest.zip", { "a.png": "a", "b.png": "b" });
        await output.waitFor(/^Imported → forest\.zip/);
        await arrive(lib, "deep/er/ocean.zip", { "c.png": "c" });
        await output.waitFor(/^Imported → deep\/er\/ocean\.zip/);

        assert.ok(signals.send());
        assert.equal(await done, 0);
        assert.deepEqual(
          output.lines.filter((text) => !/^(Watching|Stopping|Stopped)/.test(text)).length,
          2,
          "nothing else is printed",
        );
        assert.deepEqual(await countArchivesByState(lib.ctx), [{ state: "imported", count: 2 }]);
      }),
  );

  await t.test("a failed archive is reported and the next one still imports", TEST_TIMEOUT, (t) =>
    withWatch(t, async ({ lib, output }) => {
      await writeFile(await lib.inDownloads("broken.zip"), "not a zip");
      await output.waitFor(/^Failed → \S+ broken\.zip → /);
      await arrive(lib, "fine.zip", { "a.png": "a" });
      await output.waitFor(/^Imported → fine\.zip/);
    }),
  );

  await t.test("an archive that may update another is held and reported", TEST_TIMEOUT, (t) =>
    withWatch(t, async ({ lib, output }) => {
      await arrive(lib, "one/pack.zip", { "a.png": "a" });
      await output.waitFor(/^Imported → one\/pack\.zip/);
      await arrive(lib, "two/pack.zip", { "b.png": "b" });
      await output.waitFor(/^Held as a possible update → \S+ two\/pack\.zip → may update "Pack"$/);
    }),
  );

  await t.test("AC-A15 AC-I24 an import says how many warnings it had", TEST_TIMEOUT, (t) =>
    withWatch(t, async ({ lib, output }) => {
      await arrive(lib, "models.zip", { "a.gltf": "not a model", "b.gltf": "nor this" });
      await output.waitFor(
        /^Imported → models\.zip \(2 files, 2 assets\), with 2 warnings, see satchel status [0-9A-Z]{26}$/,
      );
      const broken = Array.from({ length: 1003 }, (_, n) => [`${n}.png`, "broken"]);
      await arrive(lib, "images.zip", Object.fromEntries(broken));
      await output.waitFor(/^Imported → images\.zip .*, with 1003 warnings,/);
    }),
  );

  await t.test(
    "AC-A15 what cannot be imported is told once, until it was gone",
    TEST_TIMEOUT,
    (t) =>
      withWatch(t, async ({ lib, output }) => {
        const loose = await lib.inDownloads("readme.txt");
        const told = /^Loose file, not imported → readme\.txt$/;
        /** Each archive that arrives proves that one more scan has ended. */
        const scanWith = async (name: string) => {
          await arrive(lib, `${name}.zip`, { [`${name}.dat`]: name });
          await output.waitFor(new RegExp(`^Imported → ${name}\\.zip`));
        };
        await writeFile(loose, "loose");
        await output.waitFor(told);
        await scanWith("one");
        await scanWith("two");
        assert.equal(output.matching(told).length, 1);

        await rm(loose);
        await scanWith("three");
        await scanWith("four");
        await writeFile(loose, "loose");
        await output.waitForCount(told, 2);
      }),
  );

  await t.test("AC-A20 a sidecar without its archive is told once", TEST_TIMEOUT, (t) =>
    withWatch(t, async ({ lib, output }) => {
      await writeSidecar(lib, "forest.zip", sidecarJson({ name: "Forest Tiles" }));
      const told = /^Sidecar that waits for its archive → forest\.zip\.satchel\.json$/;
      await output.waitFor(told);
      await arrive(lib, "ocean.zip", { "b.dat": "b" });
      await output.waitFor(/^Imported → ocean\.zip/);
      await arrive(lib, "forest.zip", { "a.dat": "a" });
      await output.waitFor(/^Imported → forest\.zip/);
      assert.equal(output.matching(told).length, 1);
      assert.equal(output.matching(/^Loose file/).length, 0);
      assert.equal((await packRows(lib.ctx)).at(0)?.name, "Forest Tiles");
    }),
  );

  await t.test("AC-A15 folders that cannot be read are told once", TEST_TIMEOUT, async (t) => {
    if (!CAN_DENY_READING) return;
    const locked: string[] = [];
    await withWatch(
      t,
      async ({ lib, output }) => {
        await arrive(lib, "forest.zip", { "a.dat": "a" });
        await output.waitFor(/^Imported → forest\.zip/);
        await mkdir(await lib.inDownloads("locked"));
        for (const path of [await lib.inDownloads("locked"), lib.inLibrary("unsorted/forest")]) {
          locked.push(path);
          denyReading(path);
        }
        await output.waitFor(/^Could not be read in downloads → locked$/);
        await output.waitFor(/^Pack folder that could not be read.* → unsorted\/forest$/);
        // Every scan here is a full one, so each of these finds both folders again.
        await arrive(lib, "ocean.zip", { "b.dat": "b" });
        await output.waitFor(/^Imported → ocean\.zip/);
        await arrive(lib, "river.zip", { "c.dat": "c" });
        await output.waitFor(/^Imported → river\.zip/);
        assert.equal(output.matching(/could not be read/i).length, 2);
      },
      {
        options: () => ({ rescanMs: 50 }),
        // The library can only be removed once its folders can be read again.
        release: () => {
          for (const path of locked) allowReading(path);
        },
      },
    );
  });

  await t.test("AC-A11 a sidecar that appears after its archive is applied", TEST_TIMEOUT, (t) =>
    withWatch(t, async ({ lib, output }) => {
      await arrive(lib, "forest.zip", { "a.png": "a" });
      await output.waitFor(/^Imported → forest\.zip/);
      await writeSidecar(lib, "forest.zip", sidecarJson({ name: "Forest Tiles" }));
      await output.waitFor(/^Sidecar applied → forest\.zip/);
    }),
  );

  await t.test(
    "a pack inside folders that did not exist at startup is imported",
    TEST_TIMEOUT,
    (t) =>
      withWatch(t, async ({ lib, output }) => {
        await arrive(lib, "a/b/c/deep.zip", { "a.png": "a" });
        await output.waitFor(/^Imported → a\/b\/c\/deep\.zip/);
      }),
  );

  await t.test(
    "AC-A11 a failing scan is reported and recovers on its own",
    TEST_TIMEOUT,
    async (t) => {
      // The library folder is missing at first, like a disk that is not mounted yet.
      const lib = await openTestLibrary();
      const output = new Output();
      const signals = new FakeSignals();
      const done = watchCommand(
        { ctx: lib.ctx, config: lib.config, line: output.line, readPage: null },
        { ...FAST, signals },
      );
      t.after(async () => {
        signals.send();
        await done;
        await lib.close();
      });
      await output.waitFor(/^Scan failed, trying again later → .*not mounted/);
      // A second failure shows that it was tried again.
      await output.waitForCount(/^Scan failed/, 2);
      await mkdir(lib.config.downloadsDir, { recursive: true });
      await writeZip(join(lib.config.downloadsDir, "late.zip"), { "a.png": "a" });
      await output.waitFor(/^Imported → late\.zip/);
      signals.send();
      assert.equal(await done, 0, "a failing scan never ended the process");
    },
  );

  await t.test("AC-A11 a stop waits for the import that is running", TEST_TIMEOUT, (t) => {
    const insideImport = deferred();
    const letImportEnd = deferred();
    let finished = false;
    return withWatch(
      t,
      async ({ lib, output, signals, done }) => {
        await arrive(lib, "big.zip", { "a.png": "a" });
        await insideImport.promise;
        signals.send();
        await output.waitFor(/^Stopping/);
        assert.equal(finished, false);
        letImportEnd.resolve();
        assert.equal(await done, 0);
        assert.ok(finished, "the command ended only after the import did");
        assert.deepEqual(await countArchivesByState(lib.ctx), [{ state: "imported", count: 1 }]);
        assert.equal(signals.exits.length, 0);
        assert.equal(signals.send(), false, "its signal handlers are removed");
      },
      {
        release: letImportEnd.resolve,
        options: (lib) => ({
          handlers: {
            [IMPORT_JOB]: async (payload, start) => {
              insideImport.resolve();
              await letImportEnd.promise;
              await createImportHandlers(lib.ctx, lib.config)[IMPORT_JOB](payload, start);
              finished = true;
            },
          },
        }),
      },
    );
  });

  await t.test("AC-A11 a second signal exits at once", TEST_TIMEOUT, (t) => {
    const insideImport = deferred();
    const letImportEnd = deferred();
    return withWatch(
      t,
      async ({ lib, signals }) => {
        await arrive(lib, "big.zip", { "a.png": "a" });
        await insideImport.promise;
        signals.send();
        assert.deepEqual(signals.exits, []);
        signals.send();
        assert.deepEqual(signals.exits, [1]);
      },
      {
        release: letImportEnd.resolve,
        options: () => ({
          handlers: {
            [IMPORT_JOB]: async () => {
              insideImport.resolve();
              await letImportEnd.promise;
            },
          },
        }),
      },
    );
  });

  await t.test("AC-A11 a fatal error of the runner ends the command with 1", TEST_TIMEOUT, (t) =>
    withWatch(
      t,
      async ({ lib, output, signals, done }) => {
        await arrive(lib, "a.zip", { "a.png": "a" });
        assert.equal(await done, 1);
        assert.equal(output.matching(/^The job runner stopped: /).length, 1);
        assert.equal(signals.send(), false, "its signal handlers are removed");
      },
      {
        options: (lib) => ({
          // With the database gone, the runner cannot record that the job ended.
          handlers: { [IMPORT_JOB]: async () => void (await lib.ctx.db.destroy()) },
        }),
      },
    ),
  );

  await t.test(
    "AC-A11 a folder that cannot be watched, and the system's limit, are told once and do not end the command",
    TEST_TIMEOUT,
    (t) => {
      const system = new EventEmitter();
      const failure = (code: string, path: string) =>
        Object.assign(new Error(`${code} at ${path}`), { code, path });
      return withWatch(
        t,
        async ({ lib, output, signals, done }) => {
          // The limit belongs to the system, so it is told once, not for each folder.
          system.emit("error", failure("ENOSPC", "/library/downloads/a"));
          system.emit("error", failure("ENOSPC", "/library/downloads/b"));
          system.emit("error", failure("EACCES", "/library/downloads/locked"));
          const [limit] = output.matching(/limit for watched folders/);
          assert.match(limit ?? "", /ENOSPC.*fs\.inotify\.max_user_watches/);
          assert.equal(output.matching(/limit for watched folders/).length, 1, "told once");
          assert.equal(
            output.matching(/^The folder "\/library\/downloads\/locked" cannot be watched/).length,
            1,
          );
          assert.equal(output.matching(/^Scan failed/).length, 0, "it is not a scan that failed");
          // The periodic scans still import what the system did not report.
          await arrive(lib, "a.zip", { "a.png": "a" });
          await output.waitFor(/^Imported → a\.zip/);
          signals.send();
          assert.equal(await done, 0);
        },
        {
          options: () => ({
            // The fake has only the methods that the watcher uses.
            watchFolder: (() => {
              queueMicrotask(() => system.emit("ready"));
              return Object.assign(system, { close: () => Promise.resolve() });
            }) as unknown as WatchFolder,
            rescanMs: 20,
          }),
        },
      );
    },
  );

  await t.test("untrusted text is made printable", TEST_TIMEOUT, (t) =>
    withWatch(
      t,
      async ({ lib, output }) => {
        await arrive(lib, "a.zip", { "a.png": "a" });
        await output.waitFor(/^Failed → /);
        const [failed] = output.matching(/^Failed → /);
        assert.ok(failed?.includes("\uFFFD[31mred"), failed);
        assert.ok(!(failed ?? "").includes("\u001b"), "the escape character is gone");
        assert.ok(!(failed ?? "").includes("\n"), "it stays one line");
      },
      {
        options: () => ({
          handlers: {
            [IMPORT_JOB]: async () => {
              throw new Error("\u001b[31mred\nFake line");
            },
          },
        }),
      },
    ),
  );
});

test(
  "AC-A8 the library is refused to other commands while watch runs, and status still works",
  TEST_TIMEOUT,
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "satchel-watch-"));
    const env = { LIBRARY_ROOT: root, DATA_DIR: join(root, "data"), LICENSE_FETCH: "false" };
    const run = async (...argv: string[]) => {
      const output = new Output();
      const code = await runCli(argv, env, (text) => output.line(text.trimEnd()));
      return { code, output };
    };
    const watching = new Output();
    await mkdir(join(root, "downloads"), { recursive: true });
    await writeZip(join(root, "downloads", "forest.zip"), { "a.png": "a" });
    // `watch` takes its signals from the process, so this stops it the way the system would.
    const done = runCli(["watch"], env, (text) => watching.line(text.trimEnd()));
    t.after(async () => {
      // Nothing listens when it has stopped already, and a failed test must not leave it running.
      process.emit("SIGINT");
      await done;
      await rm(root, { recursive: true, force: true });
    });
    await watching.waitFor(/^Imported → forest\.zip/);

    for (const argv of [
      ["import"],
      ["retry", "x"],
      ["held", "ignore", "x"],
      ["apply-sidecar", "x"],
    ]) {
      const refused = await run(...argv);
      assert.equal(refused.code, 1, argv.join(" "));
      assert.match(
        refused.output.lines.join("\n"),
        /Another Satchel process is using this library/,
      );
    }
    const status = await run("status");
    assert.equal(status.code, 0);
    assert.match(status.output.lines.join("\n"), /imported 1/);

    assert.ok(process.emit("SIGINT"), "the command listens for SIGINT");
    assert.equal(await done, 0);
    const again = await run("import");
    assert.equal(again.code, 0, "the lock is free after the watcher stopped");
  },
);
