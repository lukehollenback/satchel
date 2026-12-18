import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runCli } from "../src/cli.ts";
import { createImportHandlers } from "../src/import/import-archive.ts";
import type { JobHandler } from "../src/jobs/job-runner.ts";
import { countArchivesByState, IMPORT_JOB } from "../src/query/archives.ts";
import { type ProcessSignals, type WatchOptions, watchCommand } from "../src/watch-command.ts";
import { writeZip } from "./support/archives.ts";
import { type ImportLibrary, withImportLibrary } from "./support/importing.ts";
import { openTestLibrary } from "./support/library.ts";
import { sidecarJson, writeSidecar } from "./support/sidecars.ts";

const TEST_TIMEOUT = { timeout: 10_000 };
/** Short, so a test never waits for the real times, which are seconds and minutes. */
const FAST: WatchOptions = { settleMs: 0, debounceMs: 1, rescanMs: 60_000, retryMs: 10 };

interface Deferred {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
}

function deferred(): Deferred {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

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

async function withWatch(
  run: (watching: {
    readonly lib: ImportLibrary;
    readonly output: Output;
    readonly signals: FakeSignals;
    readonly done: Promise<number>;
  }) => Promise<void>,
  options: Partial<WatchOptions> = {},
): Promise<void> {
  await withImportLibrary(async (lib) => {
    const output = new Output();
    const signals = new FakeSignals();
    const done = watchCommand(
      { ctx: lib.ctx, config: lib.config, line: output.line },
      { ...FAST, signals, ...options },
    );
    try {
      await output.waitFor(/^Watching/);
      await run({ lib, output, signals, done });
    } finally {
      // A test that failed halfway must not leave a watcher running.
      signals.send();
      await done;
    }
  });
}

test("the watch command", { concurrency: true }, async (t) => {
  await t.test(
    "AC-A11 imports what arrives, one line per archive, and stops on a signal",
    TEST_TIMEOUT,
    () =>
      withWatch(async ({ lib, output, signals, done }) => {
        await writeZip(await lib.inDownloads("forest.zip"), { "a.png": "a", "b.png": "b" });
        await output.waitFor(/^Imported → forest\.zip/);
        await writeZip(await lib.inDownloads("deep/er/ocean.zip"), { "c.png": "c" });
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

  await t.test("a failed archive is reported and the next one still imports", TEST_TIMEOUT, () =>
    withWatch(async ({ lib, output }) => {
      await writeFile(await lib.inDownloads("broken.zip"), "not a zip");
      await output.waitFor(/^Failed → \S+ broken\.zip → /);
      await writeZip(await lib.inDownloads("fine.zip"), { "a.png": "a" });
      await output.waitFor(/^Imported → fine\.zip/);
    }),
  );

  await t.test("an archive that may update another is held and reported", TEST_TIMEOUT, () =>
    withWatch(async ({ lib, output }) => {
      await writeZip(await lib.inDownloads("one/pack.zip"), { "a.png": "a" });
      await output.waitFor(/^Imported → one\/pack\.zip/);
      await writeZip(await lib.inDownloads("two/pack.zip"), { "b.png": "b" });
      await output.waitFor(/^Held as a possible update → \S+ two\/pack\.zip/);
    }),
  );

  await t.test("AC-A11 a sidecar that appears after its archive is applied", TEST_TIMEOUT, () =>
    withWatch(async ({ lib, output }) => {
      await writeZip(await lib.inDownloads("forest.zip"), { "a.png": "a" });
      await output.waitFor(/^Imported → forest\.zip/);
      await writeSidecar(lib, "forest.zip", sidecarJson({ name: "Forest Tiles" }));
      await output.waitFor(/^Sidecar applied → forest\.zip/);
    }),
  );

  await t.test(
    "a pack inside folders that did not exist at startup is imported",
    TEST_TIMEOUT,
    () =>
      withWatch(async ({ lib, output }) => {
        await writeZip(await lib.inDownloads("a/b/c/deep.zip"), { "a.png": "a" });
        await output.waitFor(/^Imported → a\/b\/c\/deep\.zip/);
      }),
  );

  await t.test(
    "AC-A11 a failing scan is reported and recovers on its own",
    TEST_TIMEOUT,
    async () => {
      // The library folder is missing at first, like a disk that is not mounted yet.
      const lib = await openTestLibrary();
      const output = new Output();
      const signals = new FakeSignals();
      try {
        const done = watchCommand(
          { ctx: lib.ctx, config: lib.config, line: output.line },
          { ...FAST, signals },
        );
        await output.waitFor(/^Scan failed, trying again later → .*not mounted/);
        // A second failure shows that it was tried again.
        await output.waitForCount(/^Scan failed/, 2);
        await mkdir(lib.config.downloadsDir, { recursive: true });
        await writeZip(join(lib.config.downloadsDir, "late.zip"), { "a.png": "a" });
        await output.waitFor(/^Imported → late\.zip/);
        signals.send();
        assert.equal(await done, 0, "a failing scan never ended the process");
      } finally {
        await lib.close();
      }
    },
  );

  await t.test("AC-A11 a stop waits for the import that is running", TEST_TIMEOUT, () => {
    const insideImport = deferred();
    const letImportEnd = deferred();
    let finished = false;
    const slow =
      (real: JobHandler): JobHandler =>
      async (payload) => {
        insideImport.resolve();
        await letImportEnd.promise;
        await real(payload);
        finished = true;
      };
    return withImportLibrary(async (lib) => {
      const output = new Output();
      const signals = new FakeSignals();
      const done = watchCommand(
        { ctx: lib.ctx, config: lib.config, line: output.line },
        {
          ...FAST,
          signals,
          handlers: { [IMPORT_JOB]: slow(createImportHandlers(lib.ctx, lib.config)[IMPORT_JOB]) },
        },
      );
      await output.waitFor(/^Watching/);
      await writeZip(await lib.inDownloads("big.zip"), { "a.png": "a" });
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
    });
  });

  await t.test("AC-A11 a second signal exits at once", TEST_TIMEOUT, () => {
    const insideImport = deferred();
    const letImportEnd = deferred();
    return withImportLibrary(async (lib) => {
      const output = new Output();
      const signals = new FakeSignals();
      const done = watchCommand(
        { ctx: lib.ctx, config: lib.config, line: output.line },
        {
          ...FAST,
          signals,
          handlers: {
            [IMPORT_JOB]: async () => {
              insideImport.resolve();
              await letImportEnd.promise;
            },
          },
        },
      );
      await output.waitFor(/^Watching/);
      await writeZip(await lib.inDownloads("big.zip"), { "a.png": "a" });
      await insideImport.promise;
      signals.send();
      assert.deepEqual(signals.exits, []);
      signals.send();
      assert.deepEqual(signals.exits, [1]);
      letImportEnd.resolve();
      await done;
    });
  });

  await t.test("AC-A11 a fatal error of the runner ends the command with 1", TEST_TIMEOUT, () =>
    withImportLibrary(async (lib) => {
      const output = new Output();
      const signals = new FakeSignals();
      const done = watchCommand(
        { ctx: lib.ctx, config: lib.config, line: output.line },
        {
          ...FAST,
          signals,
          // With the database gone, the runner cannot record that the job ended.
          handlers: { [IMPORT_JOB]: async () => void (await lib.ctx.db.destroy()) },
        },
      );
      await output.waitFor(/^Watching/);
      await writeZip(await lib.inDownloads("a.zip"), { "a.png": "a" });
      assert.equal(await done, 1);
      assert.equal(output.matching(/^The job runner stopped: /).length, 1);
      assert.equal(signals.send(), false, "its signal handlers are removed");
    }),
  );

  await t.test("untrusted text is made printable", TEST_TIMEOUT, () =>
    withWatch(
      async ({ lib, output }) => {
        await writeZip(await lib.inDownloads("a.zip"), { "a.png": "a" });
        await output.waitFor(/^Failed → /);
        const [failed] = output.matching(/^Failed → /);
        assert.ok(failed?.includes("\uFFFD[31mred"), failed);
        assert.ok(!(failed ?? "").includes("\u001b"), "the escape character is gone");
        assert.ok(!(failed ?? "").includes("\n"), "it stays one line");
      },
      {
        handlers: {
          [IMPORT_JOB]: async () => {
            throw new Error("\u001b[31mred\nFake line");
          },
        },
      },
    ),
  );
});

test(
  "AC-A8 the library is refused to other commands while watch runs, and status still works",
  TEST_TIMEOUT,
  async () => {
    const root = await mkdtemp(join(tmpdir(), "satchel-watch-"));
    const env = { LIBRARY_ROOT: root, DATA_DIR: join(root, "data") };
    const run = async (...argv: string[]) => {
      const output = new Output();
      const code = await runCli(argv, env, (text) => output.line(text.trimEnd()));
      return { code, output };
    };
    try {
      await mkdir(join(root, "downloads"), { recursive: true });
      await writeZip(join(root, "downloads", "forest.zip"), { "a.png": "a" });
      const watching = new Output();
      // `watch` takes its signals from the process, so this stops it the way the system would.
      const done = runCli(["watch"], env, (text) => watching.line(text.trimEnd()));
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
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
