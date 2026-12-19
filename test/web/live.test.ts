import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";

import { InfiniteQueryObserver, QueryObserver } from "@tanstack/react-query";
import {
  followOutdated,
  hasOutdatedLists,
  readActivity,
  refreshAfterChange,
  showChanges,
} from "../../web/src/live.ts";
import { createQueryClient } from "../../web/src/queries.ts";
import { deferred } from "../support/deferred.ts";

interface Open {
  readonly client: ReturnType<typeof createQueryClient>;
  /** How often each of the two was asked for. */
  readonly asked: { list: number; number: number };
  change(): void;
  /** Keeps the next answer, which is read now. It arrives when the result is called. */
  hold(name: "activity" | "list"): () => void;
  /** Opens one that nobody opened before. */
  open(name: "list" | "number", isLive: boolean): Promise<void>;
}

/** A page that knows nothing yet. Both the list and the number are read from the library. */
function openEmptyPage(t: TestContext): Open {
  let version = 1;
  const held = new Map<string, Promise<void>>();
  const arrive = async (name: string): Promise<void> => {
    const arrival = held.get(name);
    held.delete(name);
    await arrival;
  };
  const hold = (name: string) => {
    const { promise, resolve } = deferred();
    held.set(name, promise);
    return resolve;
  };
  t.mock.method(globalThis, "fetch", async () => {
    const libraryVersion = String(version);
    await arrive("activity");
    return Response.json({ libraryVersion, inbox: 0, running: [], waiting: 0, imports: [] });
  });
  const client = createQueryClient();
  const asked = { list: 0, number: 0 };
  const open = (name: "list" | "number", isLive: boolean) => {
    const queryFn = async () => {
      const read = version;
      asked[name] += 1;
      await arrive(name);
      return read;
    };
    const observer = new QueryObserver(client, { queryKey: [name], queryFn, meta: { isLive } });
    t.after(observer.subscribe(() => {}));
    return client.refetchQueries({ queryKey: [name] });
  };
  t.after(() => client.clear());
  const change = () => {
    version += 1;
  };
  return { client, asked, change, hold, open };
}

/** The same with a list, and a number that follows the library. */
async function openPage(t: TestContext): Promise<Open> {
  const page = openEmptyPage(t);
  await readActivity(page.client);
  await Promise.all([page.open("list", false), page.open("number", true)]);
  page.asked.list = page.asked.number = 0;
  return page;
}

test("AC-U19 a change is offered for a list and followed by a number", async (t) => {
  const { client, asked, change } = await openPage(t);
  await readActivity(client);
  assert.equal(hasOutdatedLists(client), false, "Nothing changed.");
  change();
  await readActivity(client);
  await client.refetchQueries({ queryKey: ["nothing"] });
  assert.equal(hasOutdatedLists(client), true);
  assert.deepEqual(asked, { list: 0, number: 1 });
  await showChanges(client);
  assert.equal(hasOutdatedLists(client), false);
  assert.equal(asked.list, 1);
});

test("AC-U19 what a person changed on the page is shown and not offered", async (t) => {
  const { client, asked, change } = await openPage(t);
  change();
  await refreshAfterChange(client);
  assert.equal(asked.list, 1);
  await readActivity(client);
  assert.equal(hasOutdatedLists(client), false);
});

test("AC-U106 what is not on the page is forgotten when a person changed something", async (t) => {
  const { client, change } = await openPage(t);
  const read = async () => "not confirmed";
  await client.fetchQuery({ queryKey: ["shelves"], queryFn: read });
  await client.fetchQuery({ queryKey: ["preview"], queryFn: read, meta: { isFixed: true } });
  change();
  await refreshAfterChange(client);
  assert.equal(client.getQueryData(["shelves"]), undefined);
  assert.equal(client.getQueryData(["preview"]), "not confirmed", "This never changes.");
  assert.equal(client.getQueryData(["list"]), 2, "This is on the page.");
});

test("AC-U44 a list from before a change is offered, also when it arrives after it", async (t) => {
  const { client, change, hold } = await openPage(t);
  const arrive = hold("list");
  const list = client.refetchQueries({ queryKey: ["list"] });
  change();
  await readActivity(client);
  arrive();
  await list;
  assert.equal(client.getQueryData(["list"]), 1);
  assert.equal(hasOutdatedLists(client), true);
  await showChanges(client);
  assert.equal(client.getQueryData(["list"]), 2);
  assert.equal(hasOutdatedLists(client), false);
});

test("AC-U44 a list that was asked for before anything was known is offered too", async (t) => {
  const { client, change, hold, open } = openEmptyPage(t);
  const learn = hold("activity");
  const first = readActivity(client);
  const arrive = hold("list");
  const list = open("list", false);
  learn();
  await first;
  change();
  await readActivity(client);
  assert.equal(hasOutdatedLists(client), false, "There is nothing on the page yet.");
  arrive();
  await list;
  assert.equal(hasOutdatedLists(client), true);
});

for (const [state, arrivesLate] of [
  ["is there", false],
  ["is under way", true],
] as const) {
  test(`AC-U44 a list that ${state} before the first question is read again`, async (t) => {
    const { client, asked, change, hold, open } = openEmptyPage(t);
    const arrive = arrivesLate ? hold("list") : () => {};
    const list = open("list", false);
    await (arrivesLate ? new Promise(setImmediate) : list);
    change();
    await readActivity(client);
    arrive();
    await list;
    await client.refetchQueries({ queryKey: ["nothing"] });
    await new Promise(setImmediate);
    assert.equal(client.getQueryData(["list"]), 2);
    assert.equal(hasOutdatedLists(client), false);
    assert.equal(asked.list, 2);
    change();
    await readActivity(client);
    assert.equal(hasOutdatedLists(client), true);
    assert.equal(asked.list, 2, "Only the first answer makes it read again.");
  });
}

test("AC-U44 a list that could not be read again is still the old one", async (t) => {
  const { client, change } = await openPage(t);
  change();
  await readActivity(client);
  const query = client.getQueryCache().find({ queryKey: ["list"] });
  await assert.rejects(async () =>
    query?.fetch({ ...query.options, queryFn: () => Promise.reject(new Error("No.")) }),
  );
  assert.equal(hasOutdatedLists(client), true);
});

test("AC-U44 a change of a person is not offered when a poll is under way", async (t) => {
  const { client, change, hold } = await openPage(t);
  const arrive = hold("activity");
  const poll = readActivity(client);
  change();
  const refresh = refreshAfterChange(client);
  arrive();
  await Promise.all([poll, refresh]);
  await readActivity(client);
  assert.equal(client.getQueryData(["list"]), 2);
  assert.equal(hasOutdatedLists(client), false);
});

test("AC-U44 a change of a person reaches a list that was not there yet", async (t) => {
  const { client, change, hold, open } = openEmptyPage(t);
  await readActivity(client);
  const arrive = hold("list");
  void open("list", false);
  change();
  const refresh = refreshAfterChange(client);
  // By then the page knows of the change, and the old list is still under way.
  await new Promise(setImmediate);
  arrive();
  await refresh;
  assert.equal(client.getQueryData(["list"]), 2);
  assert.equal(hasOutdatedLists(client), false);
});

test("AC-U44 two changes at once are both shown", async (t) => {
  const { client, change } = openEmptyPage(t);
  change();
  const first = refreshAfterChange(client);
  change();
  await Promise.all([first, refreshAfterChange(client)]);
  assert.equal((await readActivity(client)).activity.libraryVersion, "3");
});

test("AC-U44 more of a list does not make its first part new", async (t) => {
  const { client, change } = openEmptyPage(t);
  await readActivity(client);
  const observer = new InfiniteQueryObserver(client, {
    queryKey: ["parts"],
    queryFn: async ({ pageParam }) => pageParam,
    initialPageParam: 1,
    getNextPageParam: (last: number) => last + 1,
  });
  t.after(observer.subscribe(() => {}));
  await observer.refetch();
  change();
  await readActivity(client);
  await observer.fetchNextPage();
  assert.deepEqual(client.getQueryData<{ pages: number[] }>(["parts"])?.pages, [1, 2]);
  assert.equal(hasOutdatedLists(client), true);
  await showChanges(client);
  assert.equal(hasOutdatedLists(client), false);
});

test("AC-U44 what never changes is neither offered nor read again", async (t) => {
  const { client, change } = openEmptyPage(t);
  await readActivity(client);
  let asked = 0;
  const queryFn = async () => {
    asked += 1;
    return asked;
  };
  const observer = new QueryObserver(client, {
    queryKey: ["preview"],
    queryFn,
    meta: { isFixed: true },
  });
  t.after(observer.subscribe(() => {}));
  await client.refetchQueries({ queryKey: ["preview"] });
  asked = 0;
  change();
  await readActivity(client);
  assert.equal(hasOutdatedLists(client), false);
  await showChanges(client);
  assert.equal(asked, 0);
});

test("AC-U146 a picture that arrives makes the page look at nothing else", async (t) => {
  const { client, change, open } = openEmptyPage(t);
  let looks = 0;
  t.after(
    followOutdated(client, () => {
      looks += 1;
    }),
  );
  const read = async () => "a picture";
  for (let n = 0; n < 20; n += 1) {
    await client.fetchQuery({ queryKey: ["preview", n], queryFn: read, meta: { isFixed: true } });
  }
  assert.equal(looks, 0);
  // What tells that something is out of date still does.
  await readActivity(client);
  assert.ok(looks > 0, "The activity says which library there is.");
  await open("list", false);
  change();
  looks = 0;
  await readActivity(client);
  assert.ok(looks > 0);
  assert.equal(hasOutdatedLists(client), true);
  looks = 0;
  await showChanges(client);
  assert.ok(looks > 0, "A list was read again.");
});
