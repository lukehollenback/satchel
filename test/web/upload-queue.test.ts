import assert from "node:assert/strict";
import { test } from "node:test";

import { ApiError } from "../../web/src/api.ts";
import {
  createUploadQueue,
  type UploadQueue,
  type UploadRequests,
  type UploadState,
} from "../../web/src/inbox/upload-queue.ts";
import { createUploads, type Uploads } from "../../web/src/inbox/uploads.ts";

const gone = new ApiError(404, "not_found", "Satchel does not have this upload any more.");
const offline = new ApiError(0, "offline", "Satchel cannot be reached.");
const noSession = new ApiError(401, "login_required", "Log in.");
const badFile = new ApiError(400, "bad_request", "The file broke off.");

const fileOf = (path: string, text = path) => ({ path, data: new Blob([text]) });
const filesOf = (count: number) =>
  Array.from({ length: count }, (_, index) => fileOf(`f${index}.zip`));
/** Lets everything go on that waits for nothing from outside. */
const settle = () => new Promise(setImmediate);

interface Sending {
  readonly id: string;
  readonly path: string;
  readonly signal: AbortSignal;
  readonly onProgress: (bytes: number) => void;
  readonly arrive: () => Promise<void>;
  readonly fail: (error: Error) => Promise<void>;
}

/** A server whose files arrive when the test says so. `calls` has everything else. */
class FakeServer {
  readonly calls: string[] = [];
  readonly sending: Sending[] = [];
  renamed: { path: string; storedAs: string }[] = [];
  /** What the next requests of this kind fail with. */
  readonly failures: Record<"open" | "commit" | "drop", Error[]> = {
    open: [],
    commit: [],
    drop: [],
  };
  most = 0;
  #ids = 0;

  readonly requests: UploadRequests = {
    open: async (files) => {
      this.#answer("open", files.map(({ path, size }) => `${path}:${size}`).join(" "));
      this.#ids += 1;
      return { id: `u${this.#ids}`, renamed: this.renamed };
    },
    send: (id, { path }, { signal, onProgress }) => {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      const end = async (work: () => void): Promise<void> => {
        const index = this.sending.indexOf(sending);
        if (index !== -1) this.sending.splice(index, 1);
        work();
        await settle();
      };
      const sending: Sending = {
        id,
        path,
        signal,
        onProgress,
        arrive: () => end(resolve),
        fail: (error) => end(() => reject(error)),
      };
      signal.addEventListener("abort", () => void end(() => reject(signal.reason)));
      this.sending.push(sending);
      this.most = Math.max(this.most, this.sending.length);
      return promise;
    },
    commit: async (id) => this.#answer("commit", id),
    drop: async (id) => this.#answer("drop", id),
  };

  readonly paths = (): string[] => this.sending.map(({ path }) => path);

  #answer(kind: "open" | "commit" | "drop", what: string): void {
    this.calls.push(`${kind} ${what}`);
    const failure = this.failures[kind].shift();
    if (failure) throw failure;
  }

  file(path: string): Sending {
    const found = this.sending.find((sending) => sending.path === path);
    assert.ok(found, `${path} is being sent.`);
    return found;
  }
}

interface Opened {
  readonly server: FakeServer;
  readonly queue: UploadQueue;
  readonly state: () => UploadState;
}

async function openQueue(
  files = filesOf(4),
  prepare: (server: FakeServer) => void = () => {},
): Promise<Opened> {
  const server = new FakeServer();
  prepare(server);
  let state: UploadState | undefined;
  const queue = createUploadQueue(files, server.requests, (next) => {
    state = next;
  });
  queue.start();
  await settle();
  return {
    server,
    queue,
    state: () => {
      assert.ok(state);
      return state;
    },
  };
}

async function arriveAll(server: FakeServer): Promise<void> {
  for (let next = server.sending[0]; next !== undefined; next = server.sending[0]) {
    await next.arrive();
  }
}

test("AC-U82 no more than two are sent at once", async () => {
  const { server, state } = await openQueue(filesOf(7));
  assert.deepEqual(server.paths(), ["f0.zip", "f1.zip"]);
  await server.file("f1.zip").arrive();
  assert.deepEqual(server.paths(), ["f0.zip", "f2.zip"]);
  await arriveAll(server);
  assert.equal(server.most, 2);
  assert.equal(state().phase, "added");
  assert.equal(server.calls.at(-1), "commit u1");
});

test("AC-U3 each file and the whole have their progress", async () => {
  const { server, state } = await openQueue([fileOf("a.zip", "12345"), fileOf("b.zip", "")]);
  server.file("a.zip").onProgress(3);
  const [first, second] = state().rows;
  assert.deepEqual([first?.state, first?.sent, first?.size], ["sending", 3, 5]);
  assert.deepEqual([second?.state, second?.size], ["sending", 0]);
  await server.file("a.zip").arrive();
  assert.deepEqual(state().bytes, { sent: 5, total: 5 });
  assert.deepEqual(state().files, { arrived: 1, failed: 0, total: 2 });
  assert.equal(state().rows[0]?.state, "arrived");
});

test("AC-U82 a failure leaves the others running", async () => {
  const { server, queue, state } = await openQueue();
  await server.file("f0.zip").fail(badFile);
  assert.deepEqual(server.paths(), ["f1.zip", "f2.zip"]);
  assert.equal(state().rows[0]?.error, badFile);
  await server.file("f1.zip").arrive();
  await server.file("f2.zip").fail(badFile);
  await server.file("f3.zip").arrive();
  assert.equal(state().phase, "stopped");
  assert.equal(state().problem, null);
  queue.retry(0);
  queue.start();
  assert.deepEqual(server.paths(), ["f0.zip"], "The other one is not sent.");
  await server.file("f0.zip").arrive();
  assert.equal(state().phase, "stopped");
  queue.retry();
  queue.start();
  await server.file("f2.zip").arrive();
  assert.equal(state().phase, "added");
});

test("AC-U82 a file can be sent again while others run", async () => {
  const { server, queue } = await openQueue(filesOf(2));
  await server.file("f0.zip").fail(badFile);
  queue.retry(0);
  queue.start();
  assert.deepEqual(server.paths(), ["f1.zip", "f0.zip"]);
});

test("AC-U82 nothing is committed while a file is missing", async () => {
  const { server } = await openQueue(filesOf(3));
  await server.file("f1.zip").arrive();
  await server.file("f2.zip").arrive();
  await server.file("f0.zip").fail(badFile);
  assert.deepEqual(server.calls, ["open f0.zip:6 f1.zip:6 f2.zip:6"]);
});

test("AC-U81 nothing is sent when names are refused, until it is tried again", async () => {
  const refused = new ApiError(409, "names_refused", "It is there already.");
  const { server, queue, state } = await openQueue(filesOf(1), ({ failures }) => {
    failures.open.push(refused);
  });
  assert.deepEqual(
    [state().phase, state().problem],
    ["stopped", { kind: "refused", error: refused }],
  );
  assert.deepEqual(server.sending, []);
  queue.start();
  await settle();
  assert.deepEqual(server.paths(), ["f0.zip"]);
});

test("AC-U81 a changed name is told once, and a change that nobody can see is not", async () => {
  const files = [fileOf("Pack: 1/a.png"), fileOf("Pack: 1/b?.png"), fileOf("Cafe\u0301.zip")];
  const { state } = await openQueue(files, (server) => {
    server.renamed = [
      { path: "Pack: 1/a.png", storedAs: "Pack_ 1/a.png" },
      { path: "Pack: 1/b?.png", storedAs: "Pack_ 1/b_.png" },
      { path: "Cafe\u0301.zip", storedAs: "Caf\u00e9.zip" },
    ];
  });
  assert.deepEqual(state().renamed, [
    { from: "Pack: 1", to: "Pack_ 1" },
    { from: "Pack: 1/b?.png", to: "b_.png" },
  ]);
});

for (const [what, error] of [
  ["the session ended", noSession],
  ["Satchel cannot be reached", offline],
] as const) {
  test(`AC-U85 when ${what}, what arrived stays and the rest waits`, async () => {
    const { server, queue, state } = await openQueue();
    await server.file("f0.zip").arrive();
    await server.file("f1.zip").fail(error);
    assert.deepEqual(server.paths(), ["f2.zip"], "No further file is started.");
    await server.file("f2.zip").arrive();
    assert.deepEqual([state().phase, state().problem], ["stopped", { kind: "held", error }]);
    assert.deepEqual(state().files, { arrived: 2, failed: 0, total: 4 });
    queue.start();
    assert.deepEqual(server.paths().sort(), ["f1.zip", "f3.zip"]);
    await arriveAll(server);
    assert.equal(state().phase, "added");
    assert.equal(server.calls.length, 2, "It was announced once.");
  });
}

test("AC-U85 an announcement and a commit that got no answer can go on", async () => {
  const { server, queue, state } = await openQueue(filesOf(1), ({ failures }) => {
    failures.open.push(offline);
    failures.commit.push(noSession);
  });
  assert.equal(state().problem?.kind, "held");
  queue.start();
  await settle();
  await server.file("f0.zip").arrive();
  assert.equal(state().problem?.kind, "held");
  queue.start();
  await settle();
  assert.deepEqual([state().phase, state().problem], ["added", null]);
  assert.equal(server.most, 1, "The file was not sent again.");
});

test("AC-U87 an upload that is gone is started over with the same files", async () => {
  const { server, queue, state } = await openQueue();
  await server.file("f0.zip").arrive();
  const other = server.file("f2.zip");
  await server.file("f1.zip").fail(gone);
  assert.ok(other.signal.aborted);
  assert.deepEqual([state().phase, state().problem], ["stopped", { kind: "lost", error: gone }]);
  assert.equal(state().files.arrived, 0);
  queue.start();
  await settle();
  await arriveAll(server);
  assert.deepEqual(server.calls.slice(-1), ["commit u2"]);
  assert.equal(state().phase, "added");
});

test("a commit that is refused can be tried again", async () => {
  const taken = new ApiError(409, "names_refused", "It is there already.");
  const { server, queue, state } = await openQueue(filesOf(1), ({ failures }) => {
    failures.commit.push(taken);
  });
  await server.file("f0.zip").arrive();
  assert.deepEqual(
    [state().phase, state().problem],
    ["stopped", { kind: "not-added", error: taken }],
  );
  queue.start();
  await settle();
  assert.equal(state().phase, "added");
});

test("after 5 failures in a row no further file is started", async () => {
  const { server, queue, state } = await openQueue(filesOf(30));
  while (server.sending[0]) await server.sending[0].fail(badFile);
  assert.equal(state().problem?.kind, "failing");
  // The one that ran beside the fifth ended after it.
  assert.deepEqual(state().files, { arrived: 0, failed: 6, total: 30 });
  queue.retry();
  queue.start();
  await arriveAll(server);
  assert.equal(state().phase, "added");
});

test("AC-U3 a cancelled upload is dropped, whatever it was doing", async () => {
  const running = await openQueue();
  const signals = running.server.sending.map(({ signal }) => signal);
  await running.queue.cancel();
  assert.ok(signals.every(({ aborted }) => aborted));
  assert.equal(running.server.calls.at(-1), "drop u1");
  assert.deepEqual(running.server.sending, []);
  assert.deepEqual([running.state().phase, running.state().problem], ["cancelled", null]);

  const server = new FakeServer();
  const opening = createUploadQueue(filesOf(1), server.requests, () => {});
  opening.start();
  await opening.cancel();
  assert.deepEqual(server.calls, ["open f0.zip:6", "drop u1"], "It waits for the id.");
  assert.deepEqual(server.sending, []);
});

test("a cancelled upload that cannot be dropped is left to the server", async () => {
  const { queue, state } = await openQueue(filesOf(1), ({ failures }) => {
    failures.drop.push(offline);
  });
  await queue.cancel();
  assert.equal(state().phase, "cancelled");
});

test("an upload that is being added cannot be cancelled", async () => {
  const { server, queue, state } = await openQueue(filesOf(1));
  const arrived = server.file("f0.zip").arrive();
  // The commit is on its way as soon as the last file is there.
  while (state().phase !== "adding") await Promise.resolve();
  await queue.cancel();
  await arrived;
  assert.equal(state().phase, "added");
  assert.ok(!server.calls.includes("drop u1"));
});

test("AC-U88 many files have a line only while they are sent or when they failed", async () => {
  const { server, state } = await openQueue(filesOf(5000));
  assert.deepEqual(
    state().rows.map(({ path }) => path),
    ["f0.zip", "f1.zip"],
  );
  await server.file("f0.zip").fail(badFile);
  await server.file("f1.zip").arrive();
  assert.deepEqual(
    state().rows.map(({ path, state }) => `${path} ${state}`),
    ["f2.zip sending", "f3.zip sending", "f0.zip failed"],
  );
  assert.deepEqual(state().files, { arrived: 1, failed: 1, total: 5000 });
});

function openLine(prepare: (server: FakeServer) => void = () => {}) {
  const server = new FakeServer();
  prepare(server);
  const uploads = createUploads(server.requests);
  const add = async (...paths: string[]): Promise<void> => {
    const files = paths.map((path) => fileOf(path));
    uploads.add(async () => ({ files, emptyFolders: [], unreadable: [] }));
    await settle();
  };
  return { server, uploads, add };
}

const phasesOf = (uploads: Uploads) =>
  uploads.get().map((view) => (view.kind === "upload" ? view.state.phase : view.kind));

test("AC-U89 an upload waits for the one before it", async () => {
  const { server, uploads, add } = openLine();
  await add("a.zip");
  await add("b.zip");
  await add("c.zip");
  assert.deepEqual(phasesOf(uploads), ["sending", "new", "new"]);
  assert.equal(server.calls.length, 1, "Only the first one is announced.");
  await server.file("a.zip").arrive();
  assert.deepEqual(server.paths(), ["b.zip"]);
  await server.file("b.zip").fail(badFile);
  assert.deepEqual(server.paths(), ["c.zip"], "A decision about a file holds up nobody.");
  const [, second] = uploads.get();
  assert.ok(second);
  uploads.goOn(second.key);
  assert.deepEqual(server.paths(), ["c.zip"], "It waits for its turn again.");
  await server.file("c.zip").arrive();
  assert.deepEqual(server.paths(), ["b.zip"]);
  await server.file("b.zip").arrive();
  assert.equal(server.most, 1);
  assert.deepEqual(phasesOf(uploads), ["added", "added", "added"]);
  assert.equal(uploads.hasUnfinished(), false);
});

test("AC-U89 the next upload waits too while Satchel cannot be reached", async () => {
  const { server, uploads, add } = openLine();
  await add("a.zip");
  await add("b.zip");
  await server.file("a.zip").fail(offline);
  assert.deepEqual(phasesOf(uploads), ["stopped", "new"]);
  const [first] = uploads.get();
  assert.ok(first);
  uploads.goOn(first.key);
  await server.file("a.zip").arrive();
  assert.deepEqual(server.paths(), ["b.zip"]);
});

test("AC-U86 a folder that cannot be read uploads nothing, and an empty drop says so", async () => {
  const { server, uploads } = openLine();
  const files = [fileOf("a.zip")];
  uploads.add(async () => ({ files, emptyFolders: [], unreadable: ["Pack/locked"] }));
  await settle();
  assert.deepEqual(uploads.get(), [{ key: 1, kind: "unreadable", folders: ["Pack/locked"] }]);
  assert.equal(uploads.hasUnfinished(), false);
  uploads.add(async () => ({ files: [], emptyFolders: ["Empty"], unreadable: [] }));
  await settle();
  // What the person saw before goes when there is something new.
  assert.deepEqual(uploads.get(), [{ key: 2, kind: "empty" }]);
  assert.deepEqual(server.calls, []);
});

test("AC-U84 all uploads are cancelled together and nothing is left to show", async () => {
  const { server, uploads, add } = openLine();
  await add("a.zip");
  await add("b.zip");
  let signal: AbortSignal | undefined;
  uploads.add((given) => {
    signal = given;
    return new Promise(() => {});
  });
  assert.equal(uploads.hasUnfinished(), true);
  await uploads.cancelAll();
  assert.equal(signal?.aborted, true);
  assert.deepEqual(uploads.get(), []);
  assert.equal(uploads.hasUnfinished(), false);
  assert.deepEqual(server.calls, ["open a.zip:5", "drop u1"]);
  assert.deepEqual(server.sending, []);
});
