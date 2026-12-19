import assert from "node:assert/strict";
import { test } from "node:test";

import { ApiError, type RefusedNames } from "../../web/src/api.ts";
import type { ChosenFiles } from "../../web/src/inbox/units.ts";
import {
  type Clock,
  createUploads,
  type DropView,
  type UploadLimits,
  type UploadRequests,
  type Uploads,
} from "../../web/src/inbox/uploads.ts";

const SECOND = 1000;
const MINUTE = 60 * SECOND;

const gone = () => new ApiError(404, "not_found", "Satchel does not have this upload any more.");
const offline = () => new ApiError(0, "offline", "Satchel cannot be reached.");
const noSession = () => new ApiError(401, "login_required", "Log in.");
const full = () => new ApiError(507, "disk_full", "The disk is full.");
const tooLarge = () => new ApiError(413, "too_large", "This has 23 GB.");
const broken = () => new ApiError(500, "internal", "Something went wrong.");

type Problem = RefusedNames["items"][number]["problem"];
function refusedNames(problem: Problem, ...paths: readonly string[]): ApiError {
  const items = paths.map((path) => ({ path, problem, message: `"${path}" ${problem}.` }));
  return new ApiError(409, "names_refused", "Refused.", { names: { items, more: 0 } });
}

/** Lets everything go on that waits for nothing from outside. */
const settle = async (): Promise<void> => {
  for (let n = 0; n < 5; n += 1) await new Promise(setImmediate);
};

class FakeClock implements Clock {
  #now = 0;
  #timers: { readonly at: number; readonly work: () => void }[] = [];

  readonly now = (): number => this.#now;

  readonly wait = (ms: number, work: () => void): (() => void) => {
    const timer = { at: this.#now + ms, work };
    this.#timers.push(timer);
    return () => {
      this.#timers = this.#timers.filter((other) => other !== timer);
    };
  };

  async pass(ms: number): Promise<void> {
    const end = this.#now + ms;
    for (;;) {
      const [next] = this.#timers.filter(({ at }) => at <= end).toSorted((a, b) => a.at - b.at);
      if (next === undefined) break;
      this.#timers = this.#timers.filter((timer) => timer !== next);
      this.#now = next.at;
      next.work();
      await settle();
    }
    this.#now = end;
  }
}

type Kind = "open" | "send" | "check" | "commit" | "drop";

interface Waiting {
  readonly what: string;
  readonly signal: AbortSignal | null;
  readonly onProgress: (bytes: number) => void;
  readonly answer: () => Promise<void>;
  readonly fail: (error: Error) => Promise<void>;
}

/**
 * A server that answers at once, except the requests that a test holds back. What it is asked for
 * is in `calls`, and the names that were committed are in `added`.
 */
class FakeServer {
  readonly calls: string[] = [];
  readonly added: string[] = [];
  readonly waiting: Waiting[] = [];
  /** Kinds of requests that wait for the test. */
  readonly held = new Set<Kind>();
  /** Says with what a request fails. The text is as in `calls`. */
  failWith: (what: string) => Error | null = () => null;
  limits: UploadLimits = { bytes: 20 * 1024 ** 3, files: 50_000, listBytes: 2 * 1024 * 1024 };
  most = 0;
  #sending = 0;
  readonly #open = new Map<string, readonly string[]>();
  readonly #here = new Set<string>();

  readonly requests: UploadRequests = {
    limits: async () => this.limits,
    open: (files) => {
      const names = files.map(({ path }) => path);
      return this.#ask("open", names.join(" "), () => {
        const id = `u${this.calls.filter((call) => call.startsWith("open")).length}`;
        this.#open.set(id, names);
        return { id, renamed: [] };
      });
    },
    send: async (id, { path }, { signal, onProgress }) => {
      this.#sending += 1;
      this.most = Math.max(this.most, this.#sending);
      try {
        await this.#ask("send", path, () => void this.#here.add(`${id} ${path}`), {
          signal,
          onProgress,
        });
      } finally {
        this.#sending -= 1;
      }
    },
    check: (id, path, signal) =>
      this.#ask(
        "check",
        path,
        () => ({ state: this.#here.has(`${id} ${path}`) ? ("here" as const) : "missing" }),
        { signal },
      ),
    commit: (id, signal) =>
      this.#ask("commit", this.#namesOf(id), () => void this.added.push(this.#namesOf(id)), {
        signal,
      }),
    drop: (id) => this.#ask("drop", this.#namesOf(id), () => void this.#open.delete(id)),
  };

  #namesOf(id: string): string {
    return this.#open.get(id)?.join(" ") ?? id;
  }

  #ask<T>(
    kind: Kind,
    about: string,
    work: () => T,
    { signal = null, onProgress = () => {} }: Partial<Waiting> = {},
  ): Promise<T> {
    const what = `${kind} ${about}`;
    this.calls.push(what);
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const answer = (): void => {
      const error = this.failWith(what);
      if (error === null) resolve(work());
      else reject(error);
    };
    if (!this.held.has(kind)) {
      answer();
      return promise;
    }
    const end = async (done: () => void): Promise<void> => {
      const index = this.waiting.indexOf(waiting);
      if (index !== -1) this.waiting.splice(index, 1);
      done();
      await settle();
    };
    const waiting: Waiting = {
      what,
      signal,
      onProgress,
      answer: () => end(answer),
      fail: (error) => end(() => reject(error)),
    };
    signal?.addEventListener("abort", () => void end(() => reject(signal.reason)));
    this.waiting.push(waiting);
    return promise;
  }

  take(what: string): Waiting {
    const found = this.waiting.find((waiting) => waiting.what === what);
    assert.ok(found, `${what} is waiting, and not only ${this.list().join(", ")}.`);
    return found;
  }

  readonly list = (): string[] => this.waiting.map(({ what }) => what);

  readonly count = (what: string): number => this.calls.filter((call) => call === what).length;
}

const chosen = (paths: readonly string[], more: Partial<ChosenFiles> = {}): ChosenFiles => ({
  files: paths.map((path) => ({ path, data: new Blob([path]) })),
  emptyFolders: [],
  unreadable: [],
  ...more,
});
const zips = (count: number, name = "f"): string[] =>
  Array.from({ length: count }, (_, index) => `${name}${index}.zip`);

interface Opened {
  readonly server: FakeServer;
  readonly clock: FakeClock;
  readonly uploads: Uploads;
  readonly drop: (chosen: ChosenFiles) => Promise<number>;
  /** What a person sees of a drop, or of the only one. */
  readonly look: (key?: number) => Promise<DropView>;
}

function open(): Opened {
  const [server, clock] = [new FakeServer(), new FakeClock()];
  const uploads = createUploads(server.requests, clock);
  return {
    server,
    clock,
    uploads,
    drop: async (files) => {
      uploads.add(async () => files);
      await settle();
      return uploads.get().at(-1)?.key ?? 0;
    },
    look: async (key) => {
      await clock.pass(100);
      const view = uploads.get().find((one) => key === undefined || one.key === key);
      assert.ok(view?.kind === "drop");
      return view;
    },
  };
}

const ended = (view: DropView) => {
  const { total, ...ends } = view.units;
  const some = Object.entries(ends).filter(([, count]) => count > 0);
  return [view.phase, total, Object.fromEntries(some)] as const;
};

test("AC-U82 each unit is added as soon as its own files are there", async () => {
  const { server, drop, look } = open();
  server.held.add("send");
  await drop(chosen(["a.zip", "b.zip", "a.zip.satchel.json", "c.zip"]));
  assert.deepEqual(server.list(), ["send a.zip", "send a.zip.satchel.json"]);
  await server.take("send a.zip").answer();
  assert.deepEqual(server.added, []);
  assert.deepEqual(server.list(), ["send a.zip.satchel.json", "send b.zip"]);
  await server.take("send a.zip.satchel.json").answer();
  assert.deepEqual(server.added, ["a.zip a.zip.satchel.json"]);
  const { phase, units, files, names } = await look();
  assert.deepEqual([phase, units.added, units.total], ["running", 1, 3]);
  assert.deepEqual([files, names], [{ arrived: 2, total: 4 }, ["a.zip", "b.zip", "c.zip"]]);
  await server.take("send c.zip").answer();
  await server.take("send b.zip").answer();
  assert.deepEqual(ended(await look()), ["ended", 3, { added: 3 }]);
});

test("AC-U82 never more than two files are sent at once, whatever is dropped", async () => {
  const { server, drop, look } = open();
  server.held.add("send");
  const first = await drop(chosen([...zips(5), "forest/a", "forest/b", "forest/c"]));
  const second = await drop(chosen(zips(4, "g")));
  while (server.waiting.length > 0) {
    assert.ok(server.waiting.length <= 2);
    await server.waiting.at(-1)?.answer();
  }
  assert.equal(server.most, 2);
  assert.deepEqual(ended(await look(first)), ["ended", 6, { added: 6 }]);
  assert.deepEqual(ended(await look(second)), ["ended", 4, { added: 4 }]);
});

test("AC-U82 a slow commit does not hold up the next files, and few are open at once", async () => {
  const { server, drop } = open();
  server.held.add("commit");
  await drop(chosen(zips(10)));
  assert.equal(server.list().length, 4);
  assert.equal(server.calls.filter((call) => call.startsWith("open")).length, 4);
  await server.take("commit f0.zip").answer();
  assert.deepEqual(server.added, ["f0.zip"]);
  assert.equal(server.count("open f4.zip"), 1);
});

test("AC-U82 one that fails is told, and the others go on", async () => {
  const { server, drop, look, uploads } = open();
  server.failWith = (what) => (what === "send f3.zip" ? broken() : null);
  const key = await drop(chosen(zips(30)));
  const view = await look();
  assert.deepEqual(ended(view), ["ended", 30, { added: 29, failed: 1 }]);
  assert.deepEqual(
    view.notAdded.map(({ name, state, error }) => [name, state, error?.message]),
    [["f3.zip", "failed", "Something went wrong."]],
  );
  assert.equal(server.count("drop f3.zip"), 1, "Nothing of it stays on the server.");
  assert.equal(uploads.hasUnfinished(), false);

  server.failWith = () => null;
  server.held.add("send");
  uploads.sendAgain(key, view.notAdded[0]?.index);
  await settle();
  const again = await look();
  assert.equal(uploads.hasUnfinished(), true);
  assert.deepEqual(
    again.notAdded.map(({ state, error, canSend }) => [state, error, canSend]),
    [["sending", null, false]],
    "It lost its old problem and kept its place.",
  );
  await server.take("send f3.zip").answer();
  assert.deepEqual(ended(await look()), ["ended", 30, { added: 30 }]);
  assert.equal(server.count("send f4.zip"), 1, "The others are not sent again.");
});

test("AC-U81 what is there already is counted, and only the rest is sent", async () => {
  const { server, drop, look } = open();
  const there = new Set(["open f0.zip f0.zip.satchel.json", "open f2.zip"]);
  server.failWith = (what) => {
    if (there.has(what)) return refusedNames("exists", ...what.split(" ").slice(1));
    return what === "open notes.txt" ? refusedNames("loose", "notes.txt") : null;
  };
  await drop(chosen(["f0.zip", "f0.zip.satchel.json", "f1.zip", "f2.zip", "notes.txt"]));
  const view = await look();
  assert.deepEqual(ended(view), ["ended", 4, { added: 1, there: 2, refused: 1 }]);
  assert.deepEqual([view.there, view.isFolderThere], [["f0.zip", "f2.zip"], false]);
  assert.deepEqual(
    view.notAdded.map(({ name }) => name),
    ["notes.txt"],
  );
  assert.deepEqual(
    server.calls.filter((call) => call.startsWith("send")),
    ["send f1.zip"],
  );
});

test("AC-U81 what is there already is named in the order of the drop", async () => {
  const { server, drop, look } = open();
  server.failWith = (what) => refusedNames("exists", ...what.split(" ").slice(1));
  server.held.add("open");
  await drop(chosen(["Forest/a.dat", "cave.zip"]));
  await server.take("open cave.zip").answer();
  await server.take("open Forest/a.dat").answer();
  assert.deepEqual((await look()).there, ["Forest", "cave.zip"]);
});

test("AC-U81 only what is there as a whole counts as there already", async () => {
  const { server, drop, look } = open();
  server.failWith = (what) => {
    if (what === "open a.zip a.zip.satchel.json") return refusedNames("exists", "a.zip");
    return null;
  };
  await drop(chosen(["a.zip", "a.zip.satchel.json", "b.zip"]));
  const view = await look();
  assert.deepEqual(ended(view), ["ended", 2, { added: 1, refused: 1 }]);
  assert.deepEqual(
    view.notAdded.map(({ name }) => name),
    ["a.zip"],
  );
});

test("AC-U124 the same folder dropped again sends only what is missing", async () => {
  const { server, drop, look } = open();
  const names = zips(6);
  const folder = chosen(names.map((name, n) => `all/${n % 2 === 0 ? "north/" : ""}${name}`));
  server.failWith = (what) => {
    const [kind = "", ...paths] = what.split(" ");
    // As the server has it: what was added once is there for good.
    const isThere = kind === "open" && paths.every((path) => server.added.includes(path));
    if (isThere) return refusedNames("exists", ...paths);
    return /^send f[345]/.test(what) ? tooLarge() : null;
  };
  const first = await look(await drop(folder));
  assert.deepEqual(ended(first), ["ended", 6, { added: 3, refused: 3 }]);
  assert.equal(first.leavesFolders, true);
  server.calls.length = 0;
  const failWith = server.failWith;
  server.failWith = (what) => (what.startsWith("send") ? null : failWith(what));
  assert.deepEqual(ended(await look(await drop(folder))), ["ended", 6, { added: 3, there: 3 }]);
  assert.deepEqual(server.calls.filter((call) => call.startsWith("send")).sort(), [
    "send f3.zip",
    "send f4.zip",
    "send f5.zip",
  ]);
  assert.deepEqual([...server.added].sort(), names);
});

test("AC-U124 what was dropped without a folder has left none", async () => {
  const { drop, look } = open();
  await drop(chosen(["a.zip", "forest/a.png"]));
  assert.equal((await look()).leavesFolders, false);
});

test("AC-U124 a folder of which nothing can be imported is nothing to upload", async () => {
  const { server, drop, uploads } = open();
  await drop(chosen(["all/.DS_Store"]));
  assert.deepEqual(
    uploads.get().map(({ kind }) => kind),
    ["empty"],
  );
  assert.deepEqual(server.calls, []);
});

test("AC-U125 a name that comes twice is refused with both paths, and nothing of it is sent", async () => {
  const { server, drop, look, uploads } = open();
  const key = await drop(chosen(["north/walls.zip", "south/Walls.zip", "south/a.zip"]));
  const view = await look();
  assert.deepEqual(ended(view), ["ended", 3, { added: 2, refused: 1 }]);
  assert.deepEqual(view.there, []);
  const [row] = view.notAdded;
  assert.match(row?.error?.message ?? "", /"south\/Walls\.zip".*"north\/walls\.zip"/);
  assert.equal(row?.canSend, false);
  uploads.sendAgain(key);
  await settle();
  assert.deepEqual(
    server.calls.filter((call) => call.startsWith("open")),
    ["open walls.zip", "open a.zip"],
  );
});

test("AC-U86 a folder that cannot be read is refused, and the others go on", async () => {
  const { server, drop, look, uploads } = open();
  const key = await drop(
    chosen(["forest/a.png", "cave.zip"], {
      unreadable: ["forest/x", "forest/y"].map((path) => ({ path, isFolder: true })),
    }),
  );
  const view = await look();
  assert.deepEqual(ended(view), ["ended", 2, { added: 1, refused: 1 }]);
  assert.match(view.notAdded[0]?.error?.message ?? "", /cannot read "forest\/x" and 1 more\./);
  assert.equal(view.notAdded[0]?.canSend, false);
  uploads.sendAgain(key);
  await settle();
  assert.deepEqual(server.added, ["cave.zip"]);
  assert.equal(uploads.hasUnfinished(), false);
});

test("AC-U90 one that is too large does not count as a failure", async () => {
  const { server, drop, look } = open();
  server.failWith = (what) => (/^(open f[0-7]|send f8)/.test(what) ? tooLarge() : null);
  await drop(chosen(zips(10)));
  assert.deepEqual(ended(await look()), ["ended", 10, { added: 1, refused: 9 }]);
});

test("AC-U90 what is too large is told before anything of the drop is sent", async () => {
  const { server, drop, look, uploads } = open();
  // The content of each file is its path.
  server.limits = { bytes: 40, files: 3, listBytes: 200 };
  server.held.add("open");
  const large = "x".repeat(41);
  const long = ["1", "2", "3"].map((n) => `long/${"y".repeat(5)}${n}`);
  const key = await drop(
    chosen([
      "a.zip",
      `${large}.zip`,
      `big/${large}`,
      "big/in/b.zip",
      ...["1", "2", "3", "4"].map((n) => `many/${n}`),
      "fits/1",
    ]),
  );
  const view = await look();
  assert.deepEqual(server.calls, ["open a.zip", "open fits/1"]);
  const problems = new Map(view.notAdded.map(({ name, error }) => [name, error?.message]));
  const most =
    "and an archive or folder may have at most 40 bytes. EXTRACT_MAX_BYTES raises the limit.";
  assert.deepEqual(Object.fromEntries(problems), {
    [`${large}.zip`]: `This has 45 bytes, ${most}`,
    big: `This has 57 bytes, ${most} The archives in it can be dropped on their own.`,
    many: "This has 4 files, and a folder may have at most 3 files. Pack it as an archive, and upload that.",
  });
  assert.ok(view.notAdded.every(({ state }) => state === "refused"));

  server.limits = { bytes: 1000, files: 3, listBytes: 100 };
  const listed = await look(await drop(chosen(long)));
  assert.match(
    listed.notAdded[0]?.error?.message ?? "",
    /^This has 3 files, and the list of their names has more than 100 bytes\./,
  );

  // The limit was raised, and the server has the last word.
  uploads.sendAgain(key, view.notAdded[0]?.index);
  for (const what of ["open a.zip", "open fits/1", `open ${large}.zip`]) {
    await server.take(what).answer();
  }
  assert.ok(server.added.includes(`${large}.zip`));
});

test("AC-U90 without an answer about the limits the server tells what is too large", async () => {
  const { server } = open();
  const requests = { ...server.requests, limits: () => Promise.reject(offline()) };
  const clock = new FakeClock();
  const line = createUploads(requests, clock);
  server.failWith = (what) => (what === "open a.zip" ? tooLarge() : null);
  line.add(async () => chosen(["a.zip", "b.zip"]));
  await settle();
  await clock.pass(100);
  const [view] = line.get();
  assert.ok(view?.kind === "drop");
  assert.deepEqual([view.units.added, view.units.refused], [1, 1]);
});

test("AC-U113 without an answer it tries again after longer and longer pauses", async () => {
  const { server, clock, drop, look } = open();
  server.failWith = () => offline();
  await drop(chosen(["a.zip"]));
  const tries = [];
  for (let second = 1; second <= 240; second += 1) {
    const before = server.calls.length;
    await clock.pass(SECOND);
    if (server.calls.length > before) tries.push(second);
  }
  assert.deepEqual(tries, [2, 7, 22, 52, 112, 172, 232]);
  const { phase, isRetrying } = await look();
  assert.deepEqual([phase, isRetrying], ["running", true]);
  server.failWith = () => null;
  await clock.pass(MINUTE);
  const view = await look();
  assert.deepEqual([ended(view), view.isRetrying], [["ended", 1, { added: 1 }], false]);
});

test("AC-U113 the pauses are short again after any answer", async () => {
  const { server, clock, drop } = open();
  server.failWith = () => offline();
  await drop(chosen(["a.zip", "b.zip"]));
  await clock.pass(10 * MINUTE);
  // Satchel is back, and only says no to one of them. Then it is gone again.
  server.failWith = (what) => (what === "open b.zip" ? offline() : tooLarge());
  const tries = server.count("open a.zip");
  while (server.count("open a.zip") === tries) await clock.pass(SECOND);
  const before = server.count("open b.zip");
  await clock.pass(2 * SECOND);
  assert.equal(server.count("open b.zip"), before + 1, "It does not wait for a minute.");
});

test("AC-U113 an interruption in the middle of many ends with all of them, once each", async () => {
  const { server, clock, drop, look } = open();
  const names = zips(40);
  let requests = 0;
  // Each kind of request is hit by it, and the answers are lost, too.
  server.failWith = (what) => {
    requests += 1;
    return !what.startsWith("drop") && requests % 7 < 2 ? offline() : null;
  };
  await drop(chosen(names));
  await clock.pass(60 * MINUTE);
  assert.deepEqual(ended(await look()), ["ended", 40, { added: 40 }]);
  assert.deepEqual([...server.added].sort(), [...names].sort());
});

test("AC-U123 a file whose answer was lost is asked for before it is sent again", async () => {
  const { server, clock, drop, look } = open();
  server.held.add("send");
  await drop(chosen(["a.zip", "b.zip"]));
  // This one arrived, and only its answer is lost.
  const a = server.take("send a.zip");
  const b = server.take("send b.zip");
  server.failWith = () => null;
  await a.answer();
  await b.fail(offline());
  server.held.delete("send");
  await clock.pass(2 * SECOND);
  assert.deepEqual(ended(await look()), ["ended", 2, { added: 2 }]);
  assert.deepEqual(
    server.calls.filter((call) => /(send|check) b/.test(call)),
    ["send b.zip", "check b.zip", "send b.zip"],
  );
});

test("AC-U123 a file that is there is not sent again, and a refusal is told", async () => {
  const { server, clock } = open();
  const lost = server.requests;
  const requests: UploadRequests = {
    ...lost,
    send: async (...args) => {
      await lost.send(...args);
      throw offline();
    },
  };
  const uploads = createUploads(requests, clock);
  server.failWith = (what) => (what === "check b.zip" ? tooLarge() : null);
  uploads.add(async () => chosen(["a.zip", "b.zip"]));
  await settle();
  await clock.pass(3 * SECOND);
  const [view] = uploads.get();
  assert.ok(view?.kind === "drop");
  assert.deepEqual(ended(view), ["ended", 2, { added: 1, refused: 1 }]);
  assert.deepEqual([server.count("send a.zip"), server.count("send b.zip")], [1, 1]);
  assert.equal(view.notAdded[0]?.error?.message, "This has 23 GB.");
});

test("AC-U123 a file that breaks off 5 times while Satchel answers fails", async () => {
  const { server, clock, drop, look } = open();
  server.failWith = (what) => (what === "send a.zip" ? offline() : null);
  await drop(chosen(["a.zip", "b.zip"]));
  await clock.pass(MINUTE);
  const view = await look();
  assert.deepEqual(ended(view), ["ended", 2, { added: 1, failed: 1 }]);
  assert.equal(server.count("send a.zip"), 5);
  assert.match(view.notAdded[0]?.error?.message ?? "", /broke off 5 times/);
});

test("AC-U123 a file does not fail because Satchel is gone for long", async () => {
  const { server, clock, drop, look } = open();
  server.failWith = (what) => (what.startsWith("open") ? null : offline());
  await drop(chosen(["a.zip"]));
  await clock.pass(60 * MINUTE);
  server.failWith = () => null;
  await clock.pass(MINUTE);
  assert.deepEqual(ended(await look()), ["ended", 1, { added: 1 }]);
});

test("AC-U111 a commit without an answer is asked for again", async () => {
  const { server, clock, drop, look } = open();
  server.held.add("commit");
  await drop(chosen(["a.zip"]));
  const first = server.take("commit a.zip");
  await clock.pass(2 * MINUTE);
  assert.equal(first.signal?.aborted, true);
  assert.equal(server.count("commit a.zip"), 2, "It only takes long, so there is no pause.");
  await server.take("commit a.zip").fail(offline());
  await clock.pass(2 * SECOND);
  await server.take("commit a.zip").answer();
  assert.deepEqual(ended(await look()), ["ended", 1, { added: 1 }]);
  assert.equal(server.count("open a.zip"), 1);
});

test("AC-U112 after a lost commit and a restart nothing is sent again", async () => {
  const { server, clock, drop, look, uploads } = open();
  const commits = [offline, offline, gone];
  server.failWith = (what) => (what === "commit a.zip" ? (commits.shift() ?? gone)() : null);
  const key = await drop(chosen(["a.zip", "b.zip"]));
  await clock.pass(MINUTE);
  const view = await look();
  assert.deepEqual(ended(view), ["ended", 2, { added: 1, unsure: 1 }]);
  assert.deepEqual([view.notAdded[0]?.state, view.notAdded[0]?.canSend], ["unsure", false]);
  uploads.sendAgain(key);
  await clock.pass(10 * MINUTE);
  assert.deepEqual([server.count("open a.zip"), server.count("commit a.zip")], [1, 3]);
  assert.equal(server.count("drop a.zip"), 0);
});

test("AC-U87 what the server does not have begins anew by itself, and not for ever", async () => {
  const { server, drop, look } = open();
  let losses = 2;
  server.failWith = (what) => {
    if (what === "send a.zip" && losses > 0) {
      losses -= 1;
      return gone();
    }
    return what === "send b.zip" ? gone() : null;
  };
  await drop(chosen(["a.zip", "b.zip", "c.zip"]));
  const view = await look();
  assert.deepEqual(ended(view), ["ended", 3, { added: 2, failed: 1 }]);
  assert.deepEqual([server.count("open a.zip"), server.count("open b.zip")], [3, 4]);
});

test("AC-U87 a folder that brings more each time may begin anew more often", async () => {
  const { server, drop, look } = open();
  // Each time the first file has arrived when the second one is told that the upload is gone.
  let losses = 6;
  server.failWith = (what) => {
    if (what !== "send forest/b" || losses === 0) return null;
    losses -= 1;
    return gone();
  };
  await drop(chosen(["forest/a", "forest/b", "forest/c", "forest/d"]));
  assert.deepEqual(ended(await look()), ["ended", 1, { added: 1 }]);
  assert.equal(server.calls.filter((call) => call.startsWith("open")).length, 7);
});

test("AC-U87 a commit that was never done sends all of it again", async () => {
  const { server, drop, look } = open();
  let isLost = false;
  server.failWith = (what) => {
    if (isLost || what !== "commit a.zip a.zip.satchel.json") return null;
    isLost = true;
    return gone();
  };
  await drop(chosen(["a.zip", "a.zip.satchel.json"]));
  assert.deepEqual(ended(await look()), ["ended", 1, { added: 1 }]);
  assert.equal(server.count("send a.zip"), 2);
});

const HOLDS = [
  ["login", noSession, "open f2.zip"],
  ["login", noSession, "send f2.zip"],
  ["login", noSession, "commit f2.zip"],
  ["disk", full, "send f2.zip"],
  ["disk", full, "commit f2.zip"],
] as const;
for (const [kind, error, at] of HOLDS) {
  test(`AC-U115 ${error().code} at "${at}" waits for the person`, async () => {
    const { server, clock, drop, look, uploads } = open();
    let isWrong = true;
    server.failWith = (what) => (isWrong && what === at ? error() : null);
    await drop(chosen(zips(6)));
    const later = await drop(chosen(["later.zip"]));
    const view = await look();
    assert.deepEqual([view.phase, view.hold?.kind], ["held", kind]);
    const { phase, hold } = await look(later);
    assert.deepEqual([phase, hold], ["waiting", null], "It is told once.");
    const before = server.calls.length;
    await clock.pass(60 * MINUTE);
    assert.equal(server.calls.length, before, "Nothing goes on by itself.");
    isWrong = false;
    uploads.goOn();
    await settle();
    const [first] = uploads.get();
    assert.ok(first?.kind === "drop");
    assert.deepEqual(ended(await look(first.key)), ["ended", 6, { added: 6 }]);
    assert.deepEqual(ended(await look(later)), ["ended", 1, { added: 1 }]);
    for (const name of zips(6)) {
      const sent = server.count(`send ${name}`);
      assert.equal(sent, at === `send ${name}` ? 2 : 1, `${name} is sent only as needed.`);
    }
  });
}

test("AC-U115 five failures in a row stop it, and refusals between them count for nothing", async () => {
  const { server, drop, look, uploads } = open();
  server.failWith = (what) => {
    if (what === "open f2.zip") return refusedNames("exists", "f2.zip");
    return /^send/.test(what) ? broken() : null;
  };
  const key = await drop(chosen(zips(20)));
  const view = await look();
  assert.deepEqual([view.phase, view.hold?.kind], ["held", "failing"]);
  assert.ok(view.units.failed <= 6, `${view.units.failed} failed.`);
  server.failWith = () => null;
  uploads.goOn();
  await settle();
  assert.equal((await look()).units.added, 19 - view.units.failed);
  uploads.sendAgain(key);
  await settle();
  assert.deepEqual(ended(await look()), ["ended", 20, { added: 19, there: 1 }]);
});

test("AC-U115 what comes later does not wait when the last one that was held is gone", async () => {
  const { server, drop, look, uploads } = open();
  server.failWith = (what) => (what === "send a.zip" ? full() : null);
  uploads.cancel(await drop(chosen(["a.zip"])));
  await settle();
  const later = await drop(chosen(["b.zip"]));
  assert.deepEqual(ended(await look(later)), ["ended", 1, { added: 1 }]);
});

test("AC-U115 failures with a success in between do not stop it", async () => {
  const { server, drop, look } = open();
  server.failWith = (what) => (/^send f\d*[13579]\.zip/.test(what) ? broken() : null);
  await drop(chosen(zips(40)));
  assert.deepEqual(ended(await look()), ["ended", 40, { added: 20, failed: 20 }]);
});

test("AC-U88 the first 20 that were not added are listed, and the others counted", async () => {
  const { server, drop, look } = open();
  server.failWith = (what) => (/^open f/.test(what) ? tooLarge() : null);
  await drop(chosen([...zips(25), "a.zip"]));
  const view = await look();
  assert.deepEqual([view.notAdded.length, view.moreNotAdded, view.canSendAll], [20, 5, true]);
  assert.equal(view.sending.length, 0);
});

test("AC-U89 a later drop waits, and goes on by itself", async () => {
  const { server, drop, look } = open();
  server.held.add("send");
  const first = await drop(chosen(["a.zip", "b.zip", "c.zip"]));
  const second = await drop(chosen(["d.zip"]));
  assert.deepEqual([(await look(first)).phase, (await look(second)).phase], ["running", "waiting"]);
  assert.deepEqual(server.list(), ["send a.zip", "send b.zip"]);
  for (const name of ["a", "b", "c", "d"]) await server.take(`send ${name}.zip`).answer();
  assert.deepEqual(ended(await look(second)), ["ended", 1, { added: 1 }]);
});

test("AC-U117 cancelling keeps what was added and drops the rest", async () => {
  const { server, drop, look, uploads } = open();
  server.held.add("send");
  const key = await drop(chosen(zips(5)));
  await server.take("send f0.zip").answer();
  server.held.add("commit");
  await server.take("send f1.zip").answer();
  // Now one is being added and two are being sent.
  const before = await look();
  assert.deepEqual([before.units.added, before.hasSent], [1, true]);
  uploads.cancel(key);
  await settle();
  assert.equal((await look()).phase, "cancelling");
  assert.deepEqual(server.list(), ["commit f1.zip"]);
  assert.deepEqual([server.count("drop f2.zip"), server.count("drop f3.zip")], [1, 1]);
  assert.equal(server.count("drop f1.zip"), 0);
  await server.take("commit f1.zip").answer();
  const view = await look();
  assert.deepEqual(ended(view), ["ended", 5, { added: 2, cancelled: 3 }]);
  assert.deepEqual([...server.added], ["f0.zip", "f1.zip"]);
  assert.equal(server.count("open f4.zip"), 0);
});

for (const [isThere, end] of [
  [true, "cancelled"],
  [false, "unsure"],
] as const) {
  test(`AC-U117 cancelling after a lost commit ends as ${end}`, async () => {
    const { server, clock, drop, look, uploads } = open();
    server.failWith = (what) => (what.startsWith("commit") ? offline() : null);
    const key = await drop(chosen(["a.zip"]));
    server.failWith = (what) => (what.startsWith("drop") && !isThere ? gone() : null);
    uploads.cancel(key);
    await settle();
    assert.deepEqual(ended(await look()), ["ended", 1, { [end]: 1 }]);
    await clock.pass(10 * MINUTE);
    assert.deepEqual([server.count("commit a.zip"), server.added], [1, []]);
  });
}

test("AC-U117 what the server opened too late is dropped there", async () => {
  const { server, drop, look, uploads } = open();
  server.held.add("open");
  const key = await drop(chosen(["a.zip", "b.zip", "c.zip"]));
  assert.equal((await look()).hasSent, false);
  uploads.cancel(key);
  for (const name of ["a", "b"]) await server.take(`open ${name}.zip`).answer();
  assert.deepEqual([server.count("drop a.zip"), server.count("drop b.zip")], [1, 1]);
  assert.deepEqual(ended(await look()), ["ended", 3, { cancelled: 3 }]);
  assert.equal(server.count("open c.zip"), 0);
});

test("AC-U117 cancelling one lets the next one go on, also after it was held", async () => {
  const { server, drop, look, uploads } = open();
  server.failWith = (what) => (what === "send a.zip" ? full() : null);
  const first = await drop(chosen(["a.zip"]));
  const second = await drop(chosen(["b.zip"]));
  uploads.cancel(first);
  await settle();
  assert.deepEqual(ended(await look(first)), ["ended", 1, { cancelled: 1 }]);
  // The disk is as full as before, and now the second one says so.
  assert.deepEqual([(await look(second)).hold?.kind], ["disk"]);
  uploads.goOn();
  await settle();
  assert.deepEqual(ended(await look(second)), ["ended", 1, { added: 1 }]);
});

test("AC-U84 everything is cancelled before the server forgets the session", async () => {
  const { server, drop, uploads } = open();
  server.held.add("send").add("open");
  await drop(chosen(zips(5)));
  await server.take("open f0.zip").answer();
  await drop(chosen(["later.zip"]));
  let isDone = false;
  const done = uploads.cancelAll().then(() => {
    isDone = true;
  });
  assert.deepEqual([uploads.get(), uploads.hasUnfinished()], [[], false]);
  // It is asked for at once, because the page may be closing.
  assert.equal(server.count("drop f0.zip"), 1);
  await settle();
  assert.equal(isDone, false, "One is still being opened.");
  await server.take("open f1.zip").answer();
  await done;
  assert.equal(server.count("drop f1.zip"), 1);
  assert.equal(server.calls.filter((call) => call.startsWith("open")).length, 2);
  assert.deepEqual(server.list(), []);
});

test("AC-U83 something is lost while anything is read, sent, held or tried again", async () => {
  const { server, clock, uploads } = open();
  const { promise, resolve } = Promise.withResolvers<ChosenFiles>();
  uploads.add(() => promise);
  assert.equal(uploads.hasUnfinished(), true);
  server.failWith = (what) => (what.startsWith("send") ? offline() : null);
  resolve(chosen(["a.zip"]));
  await settle();
  assert.equal(uploads.hasUnfinished(), true, "It waits for its next try.");
  server.failWith = (what) => (what.startsWith("send") ? full() : null);
  await clock.pass(2 * SECOND);
  assert.equal(uploads.hasUnfinished(), true, "It waits for the person.");
  server.failWith = () => null;
  uploads.goOn();
  await settle();
  assert.equal(uploads.hasUnfinished(), false);
});

test("AC-U118 what ended stays until it is closed, also when another one ends", async () => {
  const { server, drop, look, uploads } = open();
  server.failWith = (what) => (what === "open a.zip" ? tooLarge() : null);
  const first = await drop(chosen(["a.zip"]));
  const second = await drop(chosen(["b.zip"]));
  assert.deepEqual(ended(await look(first)), ["ended", 1, { refused: 1 }]);
  assert.deepEqual(ended(await look(second)), ["ended", 1, { added: 1 }]);
  uploads.forget(first);
  assert.deepEqual(
    uploads.get().map(({ key }) => key),
    [second],
  );
});

test("AC-U86 a drop without any file is told, and reading can be cancelled", async () => {
  const { server, uploads, drop } = open();
  await drop(chosen([], { emptyFolders: ["nothing"] }));
  assert.equal(uploads.get()[0]?.kind, "empty");
  let wasAborted = false;
  uploads.add(async (signal) => {
    await new Promise((done) => signal.addEventListener("abort", done));
    wasAborted = signal.aborted;
    return chosen(["a.zip"]);
  });
  uploads.cancel(uploads.get()[1]?.key ?? 0);
  await settle();
  assert.deepEqual([wasAborted, uploads.get().length, server.calls], [true, 1, []]);
});

test("AC-U88 the files that are sent are shown before any of them gets on", async () => {
  const { server, clock, drop, uploads } = open();
  server.held.add("open").add("send");
  await drop(chosen(["Forest/a.dat", "Forest/b.dat", "Forest/c.dat"]));
  // A server that needs longer for its answer than the page waits to draw again.
  await clock.pass(SECOND);
  await server.take("open Forest/a.dat Forest/b.dat Forest/c.dat").answer();
  await clock.pass(SECOND);
  const [view] = uploads.get();
  assert.ok(view?.kind === "drop");
  assert.deepEqual(
    view.sending.map(({ path }) => path),
    ["Forest/a.dat", "Forest/b.dat"],
  );
});

test("AC-U88 progress is told, and not more often than anybody can see", async () => {
  const { server, clock, drop, uploads, look } = open();
  server.held.add("send");
  await drop(chosen(["a.zip", "b.zip"]));
  await look();
  let told = 0;
  uploads.subscribe(() => {
    told += 1;
  });
  const { onProgress } = server.take("send a.zip");
  for (let n = 0; n < 1000; n += 1) onProgress(n % 5);
  onProgress(3);
  assert.ok(told <= 1);
  await clock.pass(SECOND);
  assert.ok(told <= 2);
  const { bytes, sending } = await look();
  assert.deepEqual([bytes.sent, sending[0]?.sent], [3, 3]);
  onProgress(400);
  assert.equal((await look()).bytes.sent, 5, "What is sent around the file does not count.");
});
