import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { DownloadsWatcher, isIgnoredPath } from "../src/watcher.ts";

const LONG_MS = 60 * 60 * 1000;
const TEST_TIMEOUT = { timeout: 10_000 };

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

async function withFolder(run: (downloads: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "satchel-watcher-"));
  const downloads = join(root, "downloads");
  await mkdir(downloads);
  try {
    await run(downloads);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function failOnError(error: unknown): void {
  throw error instanceof Error ? error : new Error(String(error));
}

test("the watcher", { concurrency: true }, async (t) => {
  await t.test("runs once at startup, and again for a file added later", TEST_TIMEOUT, () =>
    withFolder(async (downloads) => {
      const runs = countRuns();
      const watcher = new DownloadsWatcher({
        downloadsDir: downloads,
        onChange: async () => runs.note(),
        onError: failOnError,
        debounceMs: 1,
        rescanMs: LONG_MS,
        retryMs: LONG_MS,
      });
      await watcher.start();
      assert.equal(runs.calls(), 1, "start() resolves after the startup run");
      await writeFile(join(downloads, "new.zip"), "x");
      await runs.reached(2);
      await watcher.stop();
    }),
  );

  await t.test("notices a sidecar, and a file deep inside a folder pack", TEST_TIMEOUT, () =>
    withFolder(async (downloads) => {
      const runs = countRuns();
      const watcher = new DownloadsWatcher({
        downloadsDir: downloads,
        onChange: async () => runs.note(),
        onError: failOnError,
        debounceMs: 1,
        rescanMs: LONG_MS,
        retryMs: LONG_MS,
      });
      await watcher.start();
      await writeFile(join(downloads, "pack.zip.satchel.json"), "{}");
      await runs.reached(2);
      await mkdir(join(downloads, "folder", "a", "b"), { recursive: true });
      await writeFile(join(downloads, "folder", "a", "b", "deep.png"), "x");
      await runs.reached(3);
      await watcher.stop();
    }),
  );

  await t.test("changes during a run cause exactly one more run", TEST_TIMEOUT, () =>
    withFolder(async (downloads) => {
      const runs = countRuns();
      const insideFirstScan = deferred();
      const letFirstScanEnd = deferred();
      const watcher = new DownloadsWatcher({
        downloadsDir: downloads,
        onChange: async () => {
          runs.note();
          if (runs.calls() === 2) {
            insideFirstScan.resolve();
            await letFirstScanEnd.promise;
          }
        },
        onError: failOnError,
        debounceMs: 1,
        rescanMs: LONG_MS,
        retryMs: LONG_MS,
      });
      await watcher.start();
      await writeFile(join(downloads, "a.zip"), "x");
      await insideFirstScan.promise;
      // The scan is running now. Several changes must not start a second one beside it.
      await writeFile(join(downloads, "b.zip"), "x");
      await writeFile(join(downloads, "c.zip"), "x");
      watcher.request(1);
      assert.equal(runs.calls(), 2, "no run starts while another is running");
      letFirstScanEnd.resolve();
      await runs.reached(3);
      await watcher.stop();
      assert.equal(runs.calls(), 3, "the changes made during the run caused one more run");
    }),
  );

  await t.test("runs nothing after stop, and stop waits for a running scan", TEST_TIMEOUT, () =>
    withFolder(async (downloads) => {
      const runs = countRuns();
      const control = countRuns();
      const insideScan = deferred();
      const letScanEnd = deferred();
      let finished = false;
      const watcher = new DownloadsWatcher({
        downloadsDir: downloads,
        onChange: async () => {
          runs.note();
          if (runs.calls() === 2) {
            insideScan.resolve();
            await letScanEnd.promise;
            finished = true;
          }
        },
        onError: failOnError,
        debounceMs: 1,
        rescanMs: 5,
        retryMs: LONG_MS,
      });
      // A second watcher proves that the system has reported a change that the first ignores.
      const observer = new DownloadsWatcher({
        downloadsDir: downloads,
        onChange: async () => control.note(),
        onError: failOnError,
        debounceMs: 1,
        rescanMs: LONG_MS,
        retryMs: LONG_MS,
      });
      await watcher.start();
      await observer.start();
      await insideScan.promise;
      const stopped = watcher.stop();
      letScanEnd.resolve();
      await stopped;
      assert.ok(finished, "stop() returned only after the running scan ended");
      const before = runs.calls();
      await writeFile(join(downloads, "late.zip"), "x");
      await control.reached(2);
      watcher.request(1);
      assert.equal(
        runs.calls(),
        before,
        "nothing ran after stop(), neither a change nor a request",
      );
      await observer.stop();
    }),
  );

  await t.test("rescans on its own interval without any change", TEST_TIMEOUT, () =>
    withFolder(async (downloads) => {
      const runs = countRuns();
      const watcher = new DownloadsWatcher({
        downloadsDir: downloads,
        onChange: async () => runs.note(),
        onError: failOnError,
        debounceMs: LONG_MS,
        rescanMs: 5,
        retryMs: LONG_MS,
      });
      await watcher.start();
      await runs.reached(4);
      await watcher.stop();
    }),
  );

  await t.test("reports a failed scan and tries again after the retry time", TEST_TIMEOUT, () =>
    withFolder(async (downloads) => {
      const runs = countRuns();
      const errors: string[] = [];
      const watcher = new DownloadsWatcher({
        downloadsDir: downloads,
        onChange: async () => {
          runs.note();
          if (runs.calls() <= 2) throw new Error(`Failure ${runs.calls()}.`);
        },
        onError: (error) => errors.push((error as Error).message),
        debounceMs: LONG_MS,
        rescanMs: LONG_MS,
        retryMs: 5,
      });
      await watcher.start();
      assert.deepEqual(errors, ["Failure 1."], "a failing startup scan does not reject start()");
      await runs.reached(3);
      assert.deepEqual(errors, ["Failure 1.", "Failure 2."]);
      await watcher.stop();
    }),
  );

  await t.test("a failed scan waits for the retry time, so it cannot spin", TEST_TIMEOUT, () =>
    withFolder(async (downloads) => {
      const runs = countRuns();
      const seen = countRuns();
      const watcher = new DownloadsWatcher({
        downloadsDir: downloads,
        onChange: async () => {
          runs.note();
          throw new Error("Not mounted.");
        },
        onError: () => {},
        debounceMs: LONG_MS,
        rescanMs: 1,
        retryMs: LONG_MS,
      });
      // A second watcher proves that the system has reported a change that the first ignores.
      const observer = new DownloadsWatcher({
        downloadsDir: downloads,
        onChange: async () => seen.note(),
        onError: failOnError,
        debounceMs: 1,
        rescanMs: LONG_MS,
        retryMs: LONG_MS,
      });
      await watcher.start();
      await observer.start();
      await writeFile(join(downloads, "a.zip"), "x");
      await seen.reached(2);
      assert.equal(runs.calls(), 1, "neither the short rescan time nor a change ran it again");
      await observer.stop();
      await watcher.stop();
    }),
  );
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
