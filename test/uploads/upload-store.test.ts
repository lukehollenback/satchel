import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";

import { InvalidInputError } from "../../src/query/errors.ts";
import { finishUploads, HalfAddedError } from "../../src/uploads/arrival.ts";
import {
  DiskFullError,
  NamesRefusedError,
  UploadConflictError,
  UploadNotFoundError,
} from "../../src/uploads/errors.ts";
import { deferred } from "../support/deferred.ts";
import { type FsHook, withFsHook } from "../support/fs-hook.ts";
import {
  announce,
  dieAfter,
  fsError,
  onTwoDisks,
  openUploadLibrary,
  sendAll,
  streamOf,
  type UploadLibrary,
} from "../support/uploads.ts";

const TEST_TIMEOUT = { timeout: 30_000 };

/** An archive with its sidecar, another archive, and a folder with its sidecar. */
const PACKS = {
  "b.zip": "archive b",
  "a.zip": "archive a",
  "a.zip.satchel.json": "sidecar of a",
  "forest/PNG/oak.png": "oak",
  "forest/readme.txt": "read me",
  "forest.satchel.json": "sidecar of forest",
};
/** What has to be there when the name on the left is. */
const NEEDS: Readonly<Record<string, readonly string[]>> = {
  "a.zip": ["a.zip.satchel.json"],
  "forest/PNG/oak.png": ["forest/readme.txt", "forest.satchel.json"],
  "forest/readme.txt": ["forest/PNG/oak.png", "forest.satchel.json"],
};

const isHidden = (path: string): boolean => path.startsWith(".");

/** Checks that each visible name is whole, and gives the visible files. */
async function assertNothingPartial(lib: UploadLibrary, when: string): Promise<string[]> {
  const visible = Object.entries(await lib.downloads()).filter(([path]) => !isHidden(path));
  const paths = visible.map(([path]) => path);
  for (const [path, data] of visible) {
    assert.equal(data, (PACKS as Record<string, string>)[path], `${path} ${when}`);
    for (const needed of NEEDS[path] ?? []) {
      assert.ok(paths.includes(needed), `${path} without ${needed} ${when}`);
    }
  }
  return paths;
}

const DISKS: readonly (readonly [string, string, (lib: UploadLibrary) => FsHook])[] = [
  ["AC-U53", "on one disk", () => ({})],
  ["AC-U54", "on two disks", ({ config }) => onTwoDisks(config)],
  [
    "AC-U53",
    "on a disk without hard links",
    () => ({
      before: async (call) => {
        if (call === "link") throw fsError("ENOTSUP");
      },
    }),
  ],
];

for (const [id, where, hookFor] of DISKS) {
  test(
    `${id} a commit that is killed anywhere is finished or forgotten ${where}`,
    TEST_TIMEOUT,
    async (t) => {
      const ends = new Set<number>();
      let steps = 0;
      for (let isDead = true; isDead; steps += 1) {
        assert.ok(steps < 200, "The commit never ends.");
        const lib = await openUploadLibrary(t);
        const upload = await sendAll(lib.store, PACKS);
        const hook = hookFor(lib);
        isDead = await dieAfter(steps, () => lib.store.commit(upload), hook);
        const before = await assertNothingPartial(lib, `after ${steps} steps`);
        const wasCutOff = (await readdir(lib.config.downloadsDir)).some((name) =>
          name.startsWith(".satchel-upload-"),
        );

        const lines: string[] = [];
        await withFsHook(hook, () => finishUploads(lib.config, (line) => lines.push(line)));
        const after = await assertNothingPartial(lib, `after ${steps} steps and a start`);
        assert.deepEqual(
          await readdir(lib.config.downloadsDir).then((all) => all.filter(isHidden)),
          [],
        );
        assert.deepEqual(await lib.leftovers(), []);
        assert.ok(after.length === 0 || after.length === 6, `${after.length} files ${steps}`);
        assert.ok(after.length >= before.length, "Nothing that was added goes away.");
        ends.add(after.length);
        assert.ok(!wasCutOff || after.length === 6, "What was committed is there.");
        // Nothing has to be said when only the cleanup was cut off.
        if (wasCutOff && before.length < 6) assert.match(lines.join(), /complete now → /);
        if (!wasCutOff) assert.deepEqual(lines, []);
      }
      assert.deepEqual([...ends], [0, 6], "Both ends were seen, and the first came first.");
      assert.ok(steps > 10, `${steps} steps`);
    },
  );
}

test(
  "AC-U53 a start that is killed while it finishes an upload can be repeated",
  TEST_TIMEOUT,
  async (t) => {
    for (let steps = 0, isDead = true; isDead; steps += 1) {
      const lib = await openUploadLibrary(t);
      const upload = await sendAll(lib.store, PACKS);
      const isVisible = async (): Promise<boolean> =>
        (await readdir(lib.config.downloadsDir)).some((name) => !isHidden(name));
      let stopped = false;
      // Stops right after the first name was given.
      const after = async (call: string): Promise<void> => {
        if (call === "link" && (await isVisible())) stopped = true;
      };
      const before = async (): Promise<void> => {
        if (stopped) throw new Error("The process is dead.");
      };
      await assert.rejects(withFsHook({ before, after }, () => lib.store.commit(upload)));
      isDead = await dieAfter(steps, () => finishUploads(lib.config, () => {}));
      await assertNothingPartial(lib, `after ${steps} steps`);
      await finishUploads(lib.config, () => {});
      assert.deepEqual(await lib.downloads(), PACKS);
    }
  },
);

test("AC-U53 a name that was taken before the next start is not overwritten", async (t) => {
  const lib = await openUploadLibrary(t);
  const { downloadsDir } = lib.config;
  const upload = await sendAll(lib.store, PACKS);
  let stopped = false;
  const after = async (call: string): Promise<void> => {
    if (call === "rename") stopped = true;
  };
  const before = async (): Promise<void> => {
    if (stopped) throw new Error("The process is dead.");
  };
  await assert.rejects(withFsHook({ before, after }, () => lib.store.commit(upload)));
  await writeFile(join(downloadsDir, "a.zip"), "from a person");
  await mkdir(join(downloadsDir, "forest"));
  await writeFile(join(downloadsDir, "forest", "own.txt"), "from a person");

  const lines: string[] = [];
  await finishUploads(lib.config, (line) => lines.push(line));
  assert.deepEqual(await lib.downloads(), {
    "a.zip": "from a person",
    "forest/own.txt": "from a person",
    "b.zip": "archive b",
  });
  assert.equal(lines.length, 2);
  assert.match(lines.join("\n"), /complete now → b\.zip$/m);
  assert.match(lines.join("\n"), /not added.* → a\.zip, forest$/m);
});

test("AC-U53 a sidecar is taken back when its archive cannot be added any more", async (t) => {
  const lib = await openUploadLibrary(t);
  const upload = await sendAll(lib.store, PACKS);
  let stopped = false;
  const after = async (call: string, path: string): Promise<void> => {
    if (call === "link" && path.endsWith("a.zip.satchel.json")) stopped = true;
  };
  const before = async (): Promise<void> => {
    if (stopped) throw new Error("The process is dead.");
  };
  await assert.rejects(withFsHook({ before, after }, () => lib.store.commit(upload)));
  const { downloadsDir } = lib.config;
  assert.ok((await readdir(downloadsDir)).includes("a.zip.satchel.json"));
  await writeFile(join(downloadsDir, "a.zip"), "from a person");

  await finishUploads(lib.config, () => {});
  const { "a.zip.satchel.json": _, ...others } = PACKS;
  assert.deepEqual(await lib.downloads(), { ...others, "a.zip": "from a person" });
});

test("AC-U57 leftovers are gone after a restart, and what is not Satchel's stays", async (t) => {
  const lib = await openUploadLibrary(t);
  const { downloadsDir, libraryRoot } = lib.config;
  await sendAll(lib.store, PACKS);
  const copy = join(downloadsDir, ".satchel-copy-01ARZ3NDEKTSV4RRFFQ69G5FAV");
  await mkdir(copy);
  await writeFile(join(copy, "a.zip"), "arch");
  await mkdir(join(downloadsDir, ".satchel-copy-of-mine"));
  await writeFile(join(downloadsDir, ".satchel-copy-of-mine", "x"), "x");
  await writeFile(join(downloadsDir, ".satchel-upload-01ARZ3NDEKTSV4RRFFQ69G5FAV"), "a file");
  await mkdir(join(libraryRoot, ".satchel-tmp", "other"));

  const lines: string[] = [];
  await finishUploads(lib.config, (line) => lines.push(line));
  assert.deepEqual(await lib.downloads(), {
    ".satchel-copy-of-mine/x": "x",
    ".satchel-upload-01ARZ3NDEKTSV4RRFFQ69G5FAV": "a file",
  });
  assert.deepEqual(await readdir(join(libraryRoot, ".satchel-tmp")), ["other"]);
  assert.deepEqual(lines, []);
});

test("a start without a downloads folder goes on", async (t) => {
  const lib = await openUploadLibrary(t);
  await rm(lib.config.libraryRoot, { recursive: true });
  await finishUploads(lib.config, (line) => assert.fail(line));
  assert.deepEqual(await readdir(join(lib.config.libraryRoot, "..")), []);
});

test("AC-U52 a folder arrives whole or not at all", async (t) => {
  for (const hookFor of DISKS.map(([, , hook]) => hook)) {
    const lib = await openUploadLibrary(t);
    const upload = await sendAll(lib.store, PACKS);
    const hook = hookFor(lib);
    const seen: string[][] = [];
    const after = async (): Promise<void> => {
      seen.push(await assertNothingPartial(lib, "during the commit"));
    };
    await withFsHook({ ...hook, after }, () => lib.store.commit(upload));
    assert.deepEqual(await lib.downloads(), PACKS);
    assert.deepEqual(await lib.leftovers(), []);
    assert.equal(lib.arrivals(), 1);
    assert.ok(
      seen.some((paths) => paths.length > 0 && paths.length < 6),
      "It was looked at.",
    );
    assert.deepEqual(lib.problems, []);
  }
});

/** Where the disk can fail, with the disks that this is about. */
const FAILURES: readonly (readonly [string, boolean, FsHook])[] = [
  ["a flush", false, failing("sync", "ENOSPC")],
  ["a copy", true, failing("copyFile", "ENOSPC")],
  ["the folder of a copy", true, failing("mkdir", "ENOSPC")],
];

function failing(failed: string, code: string): FsHook {
  return {
    before: async (call) => {
      if (call === failed) throw fsError(code);
    },
  };
}

function both(...hooks: readonly FsHook[]): FsHook {
  return {
    before: async (call, path) => {
      for (const hook of hooks) await hook.before?.(call, path);
    },
  };
}

test("AC-U56 a disk that is full during a commit leaves nothing, and the commit can be repeated", async (t) => {
  for (const [name, isTwoDisks, hook] of FAILURES) {
    const lib = await openUploadLibrary(t);
    const upload = await sendAll(lib.store, PACKS);
    const disks = isTwoDisks ? onTwoDisks(lib.config) : {};
    const commit = withFsHook(both(disks, hook), () => lib.store.commit(upload));
    await assert.rejects(commit, DiskFullError, name);
    assert.deepEqual(await readdir(lib.config.downloadsDir), [], name);
    assert.equal(lib.arrivals(), 0);
    await withFsHook(disks, () => lib.store.commit(upload));
    assert.deepEqual(await lib.downloads(), PACKS, name);
  }
});

test("AC-U56 names that were given are taken back when a later one fails", async (t) => {
  for (const [, where, hookFor] of DISKS) {
    const lib = await openUploadLibrary(t);
    const upload = await sendAll(lib.store, PACKS);
    const isFolder = (path: string): boolean => path.endsWith("forest");
    const broken: FsHook = {
      before: async (call, path) => {
        if (call === "rename" && isFolder(path)) throw fsError("EIO");
      },
    };
    const commit = withFsHook(both(hookFor(lib), broken), () => lib.store.commit(upload));
    await assert.rejects(commit, /EIO/, where);
    assert.deepEqual(await readdir(lib.config.downloadsDir), [], where);
    assert.equal(lib.arrivals(), 0);
    await lib.store.commit(upload);
    assert.deepEqual(await lib.downloads(), PACKS, where);
  }
});

test("AC-U53 names that cannot be taken back are completed by the next start", async (t) => {
  const lib = await openUploadLibrary(t);
  const upload = await sendAll(lib.store, PACKS);
  const before = async (call: string, path: string): Promise<void> => {
    if (call === "unlink" || (call === "rename" && path.endsWith("forest"))) throw fsError("EIO");
  };
  await assert.rejects(
    withFsHook({ before }, () => lib.store.commit(upload)),
    HalfAddedError,
  );
  await assertNothingPartial(lib, "after the failure");
  await assert.rejects(lib.store.commit(upload), UploadNotFoundError);
  await finishUploads(lib.config, () => {});
  assert.deepEqual(await lib.downloads(), PACKS);
});

test("AC-U50 a name that is taken while the commit runs is refused, and the file is unchanged", async (t) => {
  for (const [, where, hookFor] of DISKS) {
    const lib = await openUploadLibrary(t);
    const { downloadsDir } = lib.config;
    const upload = await sendAll(lib.store, PACKS);
    // Right before the name is given, after every check.
    const person: FsHook = {
      before: async (call, path) => {
        if (call === "link" && path.endsWith("b.zip")) {
          await writeFile(join(downloadsDir, "b.zip"), "from a person");
        }
      },
    };
    const commit = withFsHook(both(person, hookFor(lib)), () => lib.store.commit(upload));
    await assert.rejects(commit, NamesRefusedError, where);
    assert.deepEqual(await lib.downloads(), { "b.zip": "from a person" }, where);
    await rename(join(downloadsDir, "b.zip"), join(downloadsDir, "c.zip"));
    await lib.store.commit(upload);
    assert.deepEqual(await lib.downloads(), { ...PACKS, "c.zip": "from a person" }, where);
  }
});

test("AC-U56 two uploads of one name at once give one of them", async (t) => {
  const lib = await openUploadLibrary(t);
  const noLinks = failing("link", "ENOTSUP");
  const first = await sendAll(lib.store, { "a.zip": "first", "x/1.png": "first" });
  const second = await sendAll(lib.store, { "a.zip": "second", "x/1.png": "second" });
  const results = await withFsHook(noLinks, () =>
    Promise.allSettled([lib.store.commit(first), lib.store.commit(second)]),
  );
  assert.deepEqual(results.map((result) => result.status).toSorted(), ["fulfilled", "rejected"]);
  const winner = results[0]?.status === "fulfilled" ? "first" : "second";
  assert.deepEqual(await lib.downloads(), { "a.zip": winner, "x/1.png": winner });
});

test(
  "AC-U111 a commit that is asked for again gives the same answer and adds nothing twice",
  TEST_TIMEOUT,
  async (t) => {
    const lib = await openUploadLibrary(t);
    const upload = await sendAll(lib.store, PACKS);
    const [reached, gate] = [deferred(), deferred()];
    const before = async (call: string): Promise<void> => {
      if (call !== "rename") return;
      reached.resolve();
      await gate.promise;
    };
    await withFsHook({ before }, async () => {
      const commit = lib.store.commit(upload);
      await reached.promise;
      const again = lib.store.commit(upload);
      await assert.rejects(lib.store.receive(upload, "b.zip", streamOf("x")), UploadConflictError);
      await assert.rejects(lib.store.drop(upload), UploadConflictError);
      gate.resolve();
      await Promise.all([commit, again]);
    });
    assert.deepEqual(await lib.downloads(), PACKS);
    // Also when somebody took a file out of the folder meanwhile.
    await rm(join(lib.config.downloadsDir, "b.zip"));
    await lib.store.commit(upload);
    assert.deepEqual(Object.keys(await lib.downloads()).includes("b.zip"), false);
    assert.equal(lib.arrivals(), 1);
  },
);

test("AC-U111 a commit that failed is tried anew, and gives those who wait the same error", async (t) => {
  const lib = await openUploadLibrary(t);
  const upload = await sendAll(lib.store, PACKS);
  const asked = await withFsHook(failing("sync", "ENOSPC"), () =>
    Promise.allSettled([lib.store.commit(upload), lib.store.commit(upload)]),
  );
  for (const result of asked) {
    assert.ok(result.status === "rejected" && result.reason instanceof DiskFullError);
  }
  await lib.store.commit(upload);
  assert.deepEqual(await lib.downloads(), PACKS);
});

test("AC-U111 the last 1,000 uploads that were added are known", TEST_TIMEOUT, async (t) => {
  const lib = await openUploadLibrary(t);
  const ids: string[] = [];
  await withFsHook({ skipsFlush: true }, async () => {
    for (let n = 0; n < 1001; n += 1) {
      const id = await sendAll(lib.store, { [`${n}.zip`]: "" });
      await lib.store.commit(id);
      ids.push(id);
    }
  });
  const [oldest = "", second = ""] = ids;
  await assert.rejects(lib.store.commit(oldest), UploadNotFoundError);
  await lib.store.commit(second);
});

/** A body that has sent something and then waits. */
function stalledBody(text: string): { body: ReadableStream<Uint8Array>; end: () => void } {
  let end = (): void => {};
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      end = () => controller.close();
    },
  });
  return { body, end: () => end() };
}

test("AC-U56 a commit during a running file is refused, and the file still arrives", async (t) => {
  const lib = await openUploadLibrary(t);
  const { id } = await lib.store.open(announce({ "a.zip": "archive a" }));
  const { body, end } = stalledBody("archive a");
  const running = lib.store.receive(id, "a.zip", body);
  await assert.rejects(lib.store.commit(id), UploadConflictError);
  end();
  await running;
  assert.deepEqual(await lib.downloads(), {});
  await lib.store.commit(id);
  assert.deepEqual(await lib.downloads(), { "a.zip": "archive a" });
});

test(
  "AC-U110 a file that is sent again takes the place of the one that is arriving",
  TEST_TIMEOUT,
  async (t) => {
    const lib = await openUploadLibrary(t);
    const { id } = await lib.store.open(announce({ "a.zip": "archive a" }));
    const send = (body: ReadableStream<Uint8Array>) => lib.store.receive(id, "a.zip", body);
    const ended = [send(stalledBody("gone silent").body), send(stalledBody("arch").body)].map(
      (running) => assert.rejects(running, UploadConflictError),
    );
    // The last one wins, however many there are.
    await send(streamOf("arch", "ive a"));
    await Promise.all(ended);
    assert.equal(await lib.store.check(id, "a.zip"), "here");
    await lib.store.commit(id);
    assert.deepEqual(await lib.downloads(), { "a.zip": "archive a" });
  },
);

test("AC-U110 what is written when a file is sent again never mixes with it", async (t) => {
  const lib = await openUploadLibrary(t);
  const old = "o".repeat(300_000);
  const { id } = await lib.store.open(announce({ "a.zip": old }));
  // Both write as fast as they can, and the first one is cut off at another point each time.
  for (let turns = 0; turns < 20; turns += 1) {
    const first = lib.store.receive(id, "a.zip", streamOf(...Array(30).fill("o".repeat(10_000))));
    const settled = Promise.allSettled([first]);
    for (let n = 0; n < turns; n += 1) await nextTurn();
    await lib.store.receive(id, "a.zip", streamOf(...Array(30).fill("n".repeat(10_000))));
    await settled;
    const path = join(lib.config.libraryRoot, ".satchel-tmp", "uploads", id, "a.zip");
    assert.equal(await readFile(path, "utf8"), "n".repeat(300_000));
    assert.equal(await lib.store.check(id, "a.zip"), "here");
  }
});

test("AC-U110 one that ends well after it was replaced does not count", TEST_TIMEOUT, async (t) => {
  const lib = await openUploadLibrary(t);
  const { id } = await lib.store.open(announce({ "a.zip": "archive a" }));
  const [closing, gate] = [deferred(), deferred()];
  let closed = 0;
  const beforeClose = async (): Promise<void> => {
    closed += 1;
    if (closed > 1) return;
    closing.resolve();
    await gate.promise;
  };
  await withFsHook({ beforeClose }, async () => {
    const first = Promise.allSettled([lib.store.receive(id, "a.zip", streamOf("archive a"))]);
    // All of it is on the disk, and only then the new one comes.
    await closing.promise;
    const { body, end } = stalledBody("archive a");
    const second = lib.store.receive(id, "a.zip", body);
    gate.resolve();
    await first;
    assert.equal(await lib.store.check(id, "a.zip"), "arriving");
    end();
    await second;
  });
});

test("AC-U123 the store says how a file ended", TEST_TIMEOUT, async (t) => {
  const lib = await openUploadLibrary(t);
  const { id } = await lib.store.open(announce({ "a.zip": "archive a", "b.zip": "b" }));
  const check = () => lib.store.check(id, "a.zip");
  assert.equal(await check(), "missing");
  await assert.rejects(lib.store.receive(id, "a.zip", streamOf("x"), 1), /Send it again/);
  await assert.rejects(check(), /Only 1 of the 9 bytes/);

  const full: FsHook = {
    beforeOpen: async () => {
      throw fsError("ENOSPC");
    },
  };
  const failed = withFsHook(full, () => lib.store.receive(id, "a.zip", streamOf("archive a")));
  await assert.rejects(failed, DiskFullError);
  await assert.rejects(check(), DiskFullError);

  const { body, end } = stalledBody("archive a");
  const running = lib.store.receive(id, "a.zip", body);
  assert.equal(await check(), "arriving");
  end();
  await running;
  assert.equal(await check(), "here");

  // A connection that breaks is no refusal, so the file is only missing.
  const broken = new ReadableStream<Uint8Array>({
    pull: (controller) => controller.error(new Error("reset")),
  });
  await assert.rejects(lib.store.receive(id, "a.zip", broken), /broke off/);
  assert.equal(await check(), "missing");
  await assert.rejects(lib.store.check(id, "c.zip"), InvalidInputError);
  await lib.store.drop(id);
  await assert.rejects(check(), UploadNotFoundError);
});

test("AC-U57 dropping an upload ends the file that is arriving", TEST_TIMEOUT, async (t) => {
  const lib = await openUploadLibrary(t);
  const { id } = await lib.store.open(announce({ "a.zip": "archive a" }));
  const running = assert.rejects(
    lib.store.receive(id, "a.zip", stalledBody("arch").body),
    UploadNotFoundError,
  );
  await lib.store.drop(id);
  await running;
  assert.deepEqual(await lib.leftovers(), []);
  await assert.rejects(lib.store.drop(id), UploadNotFoundError);
});

test("AC-U57 an upload that gets nothing for an hour is removed", TEST_TIMEOUT, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const lib = await openUploadLibrary(t);
  const almost = 60 * 60 * 1000 - 1;
  const files = { "pack/empty.txt": "", "a.zip": "1234", "b.zip": "1234" };
  const { id } = await lib.store.open(announce(files));
  t.mock.timers.tick(almost);
  // Each file that arrives starts the hour again, and so does each part of one.
  await lib.store.receive(id, "pack/empty.txt", null);
  t.mock.timers.tick(almost);
  /** Sends a byte each time the one before was taken, with almost an hour in between. */
  const slowBody = (bytes: number): ReadableStream<Uint8Array> => {
    let sent = 0;
    const pull = (controller: ReadableStreamDefaultController<Uint8Array>): void => {
      if (sent > 0) t.mock.timers.tick(almost);
      if (sent === 4) controller.close();
      else if (sent < bytes) controller.enqueue(new TextEncoder().encode(String(sent)));
      else t.mock.timers.tick(1);
      sent += 1;
    };
    return new ReadableStream({ pull }, { highWaterMark: 0 });
  };
  await lib.store.receive(id, "a.zip", slowBody(4));
  assert.deepEqual(await lib.leftovers(), [id]);
  await assert.rejects(lib.store.receive(id, "b.zip", slowBody(2)), UploadNotFoundError);
  await assert.rejects(lib.store.commit(id), UploadNotFoundError);
  // Waits for what is being removed, and knows nothing of this upload any more.
  await lib.store.close();
  assert.deepEqual(await lib.leftovers(), []);
  assert.deepEqual([await lib.downloads(), lib.problems], [{}, []]);
});

test("closing the store drops what was not committed", async (t) => {
  const lib = await openUploadLibrary(t);
  await sendAll(lib.store, PACKS);
  await lib.store.close();
  assert.deepEqual([await lib.leftovers(), await lib.downloads()], [[], {}]);
});

test("a leftover of a finished commit is told and gone after the next start", async (t) => {
  const lib = await openUploadLibrary(t);
  const upload = await sendAll(lib.store, PACKS);
  await withFsHook(failing("rm", "EBUSY"), () => lib.store.commit(upload));
  assert.equal(lib.problems.length, 1);
  const hidden = (await readdir(lib.config.downloadsDir)).filter(isHidden);
  assert.equal(hidden.length, 1);
  assert.equal(lib.arrivals(), 1);
  await finishUploads(lib.config, () => {});
  assert.deepEqual(await lib.downloads(), PACKS);
  assert.equal(await readFile(join(lib.config.downloadsDir, "a.zip"), "utf8"), "archive a");
});
