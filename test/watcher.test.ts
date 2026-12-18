import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";

import {
  DownloadsWatcher,
  type DownloadsWatcherOptions,
  isIgnoredPath,
  type ScanRequest,
} from "../src/watcher.ts";
import { type Deferred, deferred } from "./support/deferred.ts";

const LONG_MS = 60 * 60 * 1000;
const TEST_TIMEOUT = { timeout: 10_000 };
/**
 * The system can drop events in the first moments after a watch opens (seen on macOS), and the
 * watcher answers with a second scan after this long. Tests that need a real event write only
 * after that scan, so the event cannot be one of the dropped ones.
 */
const DEBOUNCE_MS = 100;

/** A promise per call number, so a test waits for "the third run" and never for a time. */
function countRuns(): {
  readonly calls: () => number;
  readonly reached: (count: number) => Promise<void>;
  readonly note: () => void;
} {
  let calls = 0;
  const waiting = new Map<number, Deferred>();
  const waitFor = (count: number): Deferred => {
    let entry = waiting.get(count);
    if (entry === undefined) {
      entry = deferred();
      waiting.set(count, entry);
    }
    return entry;
  };
  return {
    calls: () => calls,
    reached: (count) => (calls >= count ? Promise.resolve() : waitFor(count).promise),
    note: () => {
      calls += 1;
      waiting.get(calls)?.resolve();
    },
  };
}

function failOnError(error: unknown): void {
  throw error instanceof Error ? error : new Error(String(error));
}

/**
 * Gates that hold a scan in a test. All of them are released before the watchers are stopped,
 * because `stop()` waits for the scan that is running, and a failed assertion must end the test
 * with its message and not with a hang.
 */
class Gates {
  readonly #all: Deferred[] = [];
  open(): Deferred {
    const gate = deferred();
    this.#all.push(gate);
    return gate;
  }
  releaseAll(): void {
    for (const gate of this.#all) gate.resolve();
  }
}

type Creatable = Partial<DownloadsWatcherOptions> & Pick<DownloadsWatcherOptions, "onChange">;

interface Folder {
  readonly root: string;
  readonly downloads: string;
  /** A watcher with short times and no tolerance for errors, unless the test says otherwise. */
  readonly watcher: (options: Creatable) => DownloadsWatcher;
  /** A gate that is released when the test ends, before its watchers stop. */
  readonly gate: () => Deferred;
}

/**
 * A folder and its watchers. They end in `t.after()`, which also runs when the test times out.
 * A `finally` does not: the timed out function stays suspended, and a watcher that is left open
 * keeps the whole test process alive.
 */
async function folder(t: TestContext): Promise<Folder> {
  const root = await mkdtemp(join(tmpdir(), "satchel-watcher-"));
  const downloads = join(root, "downloads");
  await mkdir(downloads);
  const watchers: DownloadsWatcher[] = [];
  const gates = new Gates();
  t.after(async () => {
    gates.releaseAll();
    await Promise.all(watchers.map((watcher) => watcher.stop()));
    await rm(root, { recursive: true, force: true });
  });
  return {
    root,
    downloads,
    gate: () => gates.open(),
    watcher: (options) => {
      const watcher = new DownloadsWatcher({
        downloadsDir: downloads,
        onError: failOnError,
        onWatchError: failOnError,
        debounceMs: DEBOUNCE_MS,
        rescanMs: LONG_MS,
        retryMs: LONG_MS,
        ...options,
      });
      watchers.push(watcher);
      return watcher;
    },
  };
}

test("the watcher with real events", { concurrency: true }, async (t) => {
  await t.test(
    "scans at startup, again right after, and for a file added later",
    TEST_TIMEOUT,
    async (t) => {
      const { downloads, watcher: create } = await folder(t);
      const runs = countRuns();
      const watcher = create({ onChange: async () => runs.note() });
      await watcher.start();
      assert.equal(runs.calls(), 1, "start() resolves after the startup scan");
      await runs.reached(2);
      await writeFile(join(downloads, "new.zip"), "x");
      await runs.reached(3);
    },
  );

  await t.test(
    "notices a sidecar, and a file deep inside a folder pack",
    TEST_TIMEOUT,
    async (t) => {
      const { downloads, watcher: create } = await folder(t);
      const runs = countRuns();
      await create({ onChange: async () => runs.note() }).start();
      await runs.reached(2);
      await writeFile(join(downloads, "pack.zip.satchel.json"), "{}");
      await runs.reached(3);
      await mkdir(join(downloads, "folder", "a", "b"), { recursive: true });
      await writeFile(join(downloads, "folder", "a", "b", "deep.png"), "x");
      await runs.reached(4);
    },
  );

  await t.test(
    "a name that ends in a tilde is not taken for an editor's backup",
    TEST_TIMEOUT,
    async (t) => {
      const { downloads, watcher: create } = await folder(t);
      const runs = countRuns();
      await create({ onChange: async () => runs.note() }).start();
      await runs.reached(2);
      await writeFile(join(downloads, "pack~.zip~"), "x");
      await runs.reached(3);
    },
  );

  await t.test(
    "runs nothing after stop, and stop waits for a running scan",
    TEST_TIMEOUT,
    async (t) => {
      const { downloads, watcher: create, gate } = await folder(t);
      const runs = countRuns();
      const seenByObserver = countRuns();
      const insideScan = deferred();
      const letScanEnd = gate();
      let finished = false;
      const watcher = create({
        rescanMs: 5,
        onChange: async () => {
          runs.note();
          if (runs.calls() === 3) {
            insideScan.resolve();
            await letScanEnd.promise;
            finished = true;
          }
        },
      });
      // A second watcher proves that the system has reported a change that the first ignores.
      const observer = create({ onChange: async () => seenByObserver.note() });
      await watcher.start();
      await observer.start();
      await insideScan.promise;
      const stopped = watcher.stop();
      letScanEnd.resolve();
      await stopped;
      assert.ok(finished, "stop() returned only after the running scan ended");
      const before = runs.calls();
      await seenByObserver.reached(2);
      await writeFile(join(downloads, "late.zip"), "x");
      await seenByObserver.reached(3);
      watcher.request(1);
      assert.equal(
        runs.calls(),
        before,
        "nothing ran after stop(), neither a change nor a request",
      );
    },
  );

  await t.test("changes behind a link cause no scan", TEST_TIMEOUT, async (t) => {
    const { root, downloads, watcher: create } = await folder(t);
    const outside = join(root, "outside");
    await mkdir(outside);
    await symlink(
      outside,
      join(downloads, "link"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const runs = countRuns();
    const seenOutside = countRuns();
    await create({ onChange: async () => runs.note() }).start();
    await runs.reached(2);
    const observer = new DownloadsWatcher({
      downloadsDir: outside,
      onChange: async () => seenOutside.note(),
      onError: failOnError,
      onWatchError: failOnError,
      debounceMs: DEBOUNCE_MS,
    });
    t.after(() => observer.stop());
    await observer.start();
    await seenOutside.reached(2);
    await writeFile(join(outside, "behind.zip"), "x");
    await seenOutside.reached(3);
    assert.equal(runs.calls(), 2, "the folder behind the link is not watched");
  });
});

/** A watcher of the system that never reports anything, and says when it is closed. */
class SilentWatcher extends EventEmitter {
  closed = false;
  close(): Promise<void> {
    this.closed = true;
    return Promise.resolve();
  }
}

test("the follow-up scan covers events that the system dropped", TEST_TIMEOUT, async (t) => {
  const { watcher: create } = await folder(t);
  const runs = countRuns();
  const system = new SilentWatcher();
  const watcher = create({
    debounceMs: 5,
    onChange: async () => runs.note(),
    // @ts-expect-error The silent watcher has only the methods that the watcher uses.
    watchFolder: () => {
      queueMicrotask(() => system.emit("ready"));
      return system;
    },
  });
  await watcher.start();
  assert.equal(runs.calls(), 1);
  // No event came, as when the system drops the ones of its first moments.
  await runs.reached(2);
});

test(
  "an error of the system's watcher never ends the watcher, and is told once per path",
  TEST_TIMEOUT,
  async (t) => {
    const { watcher: create } = await folder(t);
    const runs = countRuns();
    const told: string[] = [];
    const system = new SilentWatcher();
    const failure = (code: string, path?: string) =>
      Object.assign(new Error(`${code} at ${path}`), { code, path });
    const watcher = create({
      debounceMs: 5,
      onChange: async () => runs.note(),
      onWatchError: (error) => told.push(`${error.code} ${error.path ?? ""}`),
      // @ts-expect-error The silent watcher has only the methods that the watcher uses.
      watchFolder: () => {
        queueMicrotask(() => {
          // One before the system is ready, as an unreadable folder or the inotify limit gives.
          system.emit("error", failure("EACCES", "/a"));
          system.emit("ready");
        });
        return system;
      },
    });
    await watcher.start();
    system.emit("error", failure("EACCES", "/a"));
    system.emit("error", failure("EACCES", "/b"));
    // The limit for watched folders belongs to the system, so it is told once, not per folder.
    system.emit("error", failure("ENOSPC", "/a"));
    system.emit("error", failure("ENOSPC", "/b"));
    system.emit("error", failure("ENOSPC", "/a"));
    assert.deepEqual(told, ["EACCES /a", "EACCES /b", "ENOSPC /a"]);
    await runs.reached(2);
  },
);

test("a stop during startup closes the watcher and runs nothing", TEST_TIMEOUT, async (t) => {
  const { watcher: create } = await folder(t);
  const runs = countRuns();
  const system = new SilentWatcher();
  const watcher = create({
    onChange: async () => runs.note(),
    // @ts-expect-error The silent watcher has only the methods that the watcher uses.
    watchFolder: () => system,
  });
  const starting = watcher.start();
  await watcher.stop();
  system.emit("ready");
  await starting;
  assert.ok(system.closed);
  assert.equal(runs.calls(), 0);
});

/**
 * With the clock under the test's control, planned scans can be checked to the millisecond.
 * Events and `request()` take the same path, so these do not need the system to send any.
 */
async function withClock(
  t: TestContext,
  run: (clock: {
    readonly watcher: (options: Creatable) => DownloadsWatcher;
    readonly tick: (ms: number) => Promise<void>;
    readonly now: () => number;
    /** A gate that is released when the test ends, before its watchers stop. */
    readonly gate: () => Deferred;
  }) => Promise<void>,
): Promise<void> {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  // The monotonic clock that the watcher is given. It moves with the ticks and never goes back,
  // while the wall clock (`Date`) can be set by a test.
  let monotonic = 0;
  const watchers: DownloadsWatcher[] = [];
  const gates = new Gates();
  t.after(async () => {
    gates.releaseAll();
    await Promise.all(watchers.map((watcher) => watcher.stop()));
  });
  await run({
    gate: () => gates.open(),
    watcher: (options) => {
      const watcher = new DownloadsWatcher({
        downloadsDir: tmpdir(),
        onError: failOnError,
        onWatchError: failOnError,
        debounceMs: 50,
        maxWaitMs: 200,
        rescanMs: 10_000,
        retryMs: 100,
        now: () => monotonic,
        ...options,
      });
      watchers.push(watcher);
      return watcher;
    },
    tick: async (ms) => {
      monotonic += ms;
      t.mock.timers.tick(ms);
      // Lets the promises of a scan that ended run, before the next look.
      await new Promise((resolve) => setImmediate(resolve));
    },
    now: () => Date.now(),
  });
}

test(
  "changes during a scan cause exactly one more, and never an overlapping one",
  TEST_TIMEOUT,
  (t) =>
    withClock(t, async ({ watcher: create, tick, gate: openGate }) => {
      const starts: number[] = [];
      let isRunning = false;
      let gate = openGate();
      const watcher = create({
        onChange: async () => {
          assert.equal(isRunning, false, "two scans overlap");
          isRunning = true;
          starts.push(Date.now());
          await gate.promise;
          isRunning = false;
        },
      });
      watcher.request(0);
      await tick(0);
      assert.equal(starts.length, 1);
      for (let n = 0; n < 5; n += 1) {
        watcher.request(10);
        await tick(10);
      }
      assert.equal(starts.length, 1, "nothing starts while a scan is running");
      gate.resolve();
      await tick(0);
      gate = openGate();
      await tick(50);
      assert.equal(starts.length, 2, "one more, after the changes");
      gate.resolve();
      await tick(0);
      // The full scan ended at 50, and the rescan is counted from there, so it comes at 10050.
      await tick(9_949);
      assert.equal(starts.length, 2, "and no other until the rescan");
      await tick(1);
      assert.equal(starts.length, 3);
    }),
);

test("steady changes cannot hold back a scan for longer than the maximum wait", TEST_TIMEOUT, (t) =>
  withClock(t, async ({ watcher: create, tick }) => {
    const starts: number[] = [];
    const watcher = create({ onChange: async () => void starts.push(Date.now()) });
    for (let at = 0; at < 1_000; at += 10) {
      watcher.request(50);
      await tick(10);
    }
    assert.equal(starts[0], 200, "the first scan came at the end of the maximum wait");
    for (let n = 1; n < starts.length; n += 1) {
      assert.ok((starts[n] ?? 0) - (starts[n - 1] ?? 0) <= 210, `gap before scan ${n}`);
    }
    assert.ok(starts.length >= 4);
  }),
);

test("changes cannot push back a retry or a rescan, only bring it forward", TEST_TIMEOUT, (t) =>
  withClock(t, async ({ watcher: create, tick }) => {
    const starts: number[] = [];
    const errors: string[] = [];
    const watcher = create({
      onChange: async () => {
        starts.push(Date.now());
        if (starts.length === 1) throw new Error("Not mounted.");
      },
      onError: (error) => errors.push((error as Error).message),
    });
    watcher.request(0);
    await tick(0);
    assert.deepEqual(errors, ["Not mounted."]);
    // The retry is planned for 100 ms. Changes that ask for much longer must not move it.
    for (let at = 0; at < 90; at += 10) {
      watcher.request(500);
      await tick(10);
    }
    assert.equal(starts.length, 1, "not before its time");
    await tick(10);
    assert.deepEqual(starts, [0, 100], "the retry came when it was planned");
  }),
);

test(
  "a failed scan waits for the retry time and not for the shorter rescan time",
  TEST_TIMEOUT,
  (t) =>
    withClock(t, async ({ watcher: create, tick }) => {
      let starts = 0;
      const watcher = create({
        rescanMs: 1,
        retryMs: 500,
        onChange: async () => {
          starts += 1;
          throw new Error("Not mounted.");
        },
        onError: () => {},
      });
      watcher.request(0);
      await tick(0);
      await tick(499);
      assert.equal(starts, 1, "it cannot spin");
      await tick(1);
      assert.equal(starts, 2);
    }),
);

test("a request made during a scan keeps its own delay", TEST_TIMEOUT, (t) =>
  withClock(t, async ({ watcher: create, tick, gate: openGate }) => {
    const starts: number[] = [];
    const gate = openGate();
    const watcher = create({
      maxWaitMs: 5_000,
      onChange: async () => {
        starts.push(Date.now());
        if (starts.length === 1) await gate.promise;
      },
    });
    watcher.request(0);
    await tick(0);
    watcher.request(2_000);
    gate.resolve();
    await tick(0);
    await tick(1_999);
    assert.equal(
      starts.length,
      1,
      "it waits for the 2 seconds that it asked for, not the debounce",
    );
    await tick(1);
    assert.deepEqual(starts, [0, 2_000]);
  }),
);

test(
  "stop aborts the scan that is running, which is not reported as a failure",
  TEST_TIMEOUT,
  (t) =>
    withClock(t, async ({ watcher: create, tick }) => {
      let seen: ScanRequest | null = null;
      const watcher = create({
        onChange: (scan) =>
          new Promise<void>((_, reject) => {
            seen = scan;
            scan.signal.addEventListener("abort", () => reject(scan.signal.reason));
          }),
      });
      watcher.request(0);
      await tick(0);
      assert.equal((seen as ScanRequest | null)?.signal.aborted, false);
      await watcher.stop();
      assert.equal((seen as ScanRequest | null)?.signal.aborted, true);
    }),
);

test("a scan that a change caused leaves the full checks to the timed ones", TEST_TIMEOUT, (t) =>
  withClock(t, async ({ watcher: create, tick }) => {
    const full: boolean[] = [];
    const watcher = create({
      rescanMs: 1_000,
      onChange: async ({ isFull }) => void full.push(isFull),
    });
    watcher.request(0);
    await tick(0);
    watcher.request(10);
    await tick(10);
    assert.deepEqual(
      full,
      [true, false],
      "the first scan is full, and one that a change caused is not",
    );
    await tick(1_000);
    assert.deepEqual(full, [true, false, true], "the timer's scan is");
    watcher.request(10);
    await tick(10);
    assert.equal(full.at(-1), false);
  }),
);

test(
  "a full scan comes one interval after the last full one, whatever came between",
  TEST_TIMEOUT,
  (t) =>
    withClock(t, async ({ watcher: create, tick }) => {
      const scans: { at: number; isFull: boolean }[] = [];
      const watcher = create({
        rescanMs: 1_000,
        onChange: async ({ isFull }) => void scans.push({ at: Date.now(), isFull }),
      });
      watcher.request(0);
      await tick(0);
      // A change scan at 900 must not move the next full scan from 1000 to 1900.
      await tick(850);
      watcher.request(50);
      await tick(50);
      await tick(99);
      assert.deepEqual(scans, [
        { at: 0, isFull: true },
        { at: 900, isFull: false },
      ]);
      await tick(1);
      assert.deepEqual(scans.at(-1), { at: 1_000, isFull: true });
    }),
);

test(
  "a failed full scan is tried again after the retry time, also after a change scan",
  TEST_TIMEOUT,
  (t) =>
    withClock(t, async ({ watcher: create, tick }) => {
      const scans: boolean[] = [];
      const watcher = create({
        rescanMs: 120,
        retryMs: 500,
        onChange: async ({ isFull }) => {
          scans.push(isFull);
          if (isFull && scans.length > 1) throw new Error("Not mounted.");
        },
        onError: () => {},
      });
      watcher.request(0);
      await tick(0);
      await tick(100);
      watcher.request(10);
      await tick(10);
      assert.deepEqual(scans, [true, false], "a change scan at 110");
      await tick(10);
      assert.deepEqual(scans, [true, false, true], "the full scan at 120, and not at 230");
      await tick(499);
      assert.equal(scans.length, 3, "its failure is tried again after the retry time, not at once");
      await tick(1);
      assert.equal(scans.length, 4);
    }),
);

test("a scan that changes cause leaves a pause as long as the last scan took", TEST_TIMEOUT, (t) =>
  withClock(t, async ({ watcher: create, tick, gate: openGate }) => {
    const starts: number[] = [];
    let gate = openGate();
    const watcher = create({
      rescanMs: LONG_MS,
      onChange: async () => {
        starts.push(Date.now());
        await gate.promise;
      },
    });
    /** Ends the scan that is running, at the current time. */
    const endScan = async () => {
      gate.resolve();
      await tick(0);
      gate = openGate();
    };
    /** Lets time pass with a change in every step, as while many files are copied. */
    const changeFor = async (ms: number, step: number) => {
      for (let passed = 0; passed < ms; passed += step) {
        watcher.request(50);
        await tick(step);
      }
    };
    watcher.request(0);
    await tick(0);
    await changeFor(1_000, 100);
    await endScan();
    await changeFor(990, 10);
    assert.deepEqual(starts, [0], "the maximum wait is over, but not the pause");
    await changeFor(10, 10);
    assert.deepEqual(starts, [0, 2_000]);

    // However long a scan takes, the next change waits for a minute at most.
    await changeFor(600_000, 100_000);
    await endScan();
    await changeFor(59_000, 1_000);
    assert.equal(starts.length, 2);
    await changeFor(1_000, 1_000);
    assert.deepEqual(starts, [0, 2_000, 662_000]);
  }),
);

test("after a failed full scan, only the retry is a full one", TEST_TIMEOUT, (t) =>
  withClock(t, async ({ watcher: create, tick }) => {
    const scans: { at: number; isFull: boolean }[] = [];
    const watcher = create({
      onChange: async ({ isFull }) => {
        scans.push({ at: Date.now(), isFull });
        if (scans.length === 1) throw new Error("Not mounted.");
      },
      onError: () => {},
    });
    watcher.request(0);
    await tick(0);
    watcher.request(30);
    await tick(30);
    assert.deepEqual(scans, [
      { at: 0, isFull: true },
      { at: 30, isFull: false },
    ]);
    // Changes that keep coming hold back neither the retry nor what it checks.
    for (let at = 30; at < 100; at += 10) {
      watcher.request(50);
      await tick(10);
    }
    assert.deepEqual(scans.slice(2), [{ at: 100, isFull: true }]);
    watcher.request(30);
    await tick(30);
    assert.equal(scans.at(-1)?.isFull, false);
  }),
);

test("stop waits for the scan that is running", TEST_TIMEOUT, (t) =>
  withClock(t, async ({ watcher: create, tick, gate: openGate }) => {
    const gate = openGate();
    const watcher = create({ onChange: () => gate.promise });
    watcher.request(0);
    await tick(0);
    let isStopped = false;
    const stopped = watcher.stop().then(() => {
      isStopped = true;
    });
    await tick(0);
    assert.equal(isStopped, false);
    gate.resolve();
    await stopped;
  }),
);

test("a scan that takes longer than the rescan time is not followed at once", TEST_TIMEOUT, (t) =>
  withClock(t, async ({ watcher: create, tick, gate: openGate }) => {
    let scans = 0;
    let gate = openGate();
    const watcher = create({
      rescanMs: 100,
      onChange: async () => {
        scans += 1;
        await gate.promise;
      },
    });
    watcher.request(0);
    await tick(0);
    await tick(250);
    gate.resolve();
    gate = openGate();
    await tick(0);
    await tick(99);
    assert.equal(scans, 1, "the next full scan is an interval after the end of this one");
    await tick(1);
    assert.equal(scans, 2);
  }),
);

test("plans never read the wall clock, which can be set back", TEST_TIMEOUT, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(Date, "now", () => {
    throw new Error("The wall clock was read.");
  });
  const starts: number[] = [];
  const watcher = new DownloadsWatcher({
    downloadsDir: tmpdir(),
    onError: failOnError,
    onWatchError: failOnError,
    debounceMs: 50,
    onChange: async () => void starts.push(starts.length),
  });
  t.after(() => watcher.stop());
  watcher.request(0);
  t.mock.timers.tick(0);
  await new Promise((resolve) => setImmediate(resolve));
  watcher.request(50);
  t.mock.timers.tick(50);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(starts.length, 2);
});

test("the watcher ignores what discovery ignores", () => {
  const root = join(tmpdir(), "downloads");
  const ignored = (...parts: string[]) => isIgnoredPath(root, join(root, ...parts));
  assert.equal(ignored("pack.zip"), false);
  assert.equal(ignored("pack.zip.satchel.json"), false);
  assert.equal(ignored("folder", "deep", "a.png"), false);
  assert.equal(ignored(".hidden"), true);
  assert.equal(ignored("folder", ".DS_Store"), true);
  assert.equal(ignored("pack.zip.part"), true);
  assert.equal(ignored("pack.zip.crdownload"), true);
  assert.equal(ignored("a.TMP"), true);
  assert.equal(ignored("folder", "Thumbs.db"), true);
  assert.equal(ignored("__MACOSX", "x", "y.png"), true, "everything inside an ignored folder");
  assert.equal(isIgnoredPath(root, root), false, "the folder itself");
  assert.equal(isIgnoredPath(root, join(root, "..", ".config")), false, "folders above it");
});
