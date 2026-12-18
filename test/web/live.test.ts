import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";

import { QueryObserver } from "@tanstack/react-query";
import {
  hasOutdatedLists,
  readActivity,
  refreshAfterChange,
  showChanges,
} from "../../web/src/live.ts";
import { createQueryClient } from "../../web/src/queries.ts";

interface Open {
  readonly client: ReturnType<typeof createQueryClient>;
  /** How often each of the two was asked for. */
  readonly asked: { list: number; number: number };
  change(): void;
}

/** A page with a list, and a number that follows the library. The clock moves with each request. */
async function openPage(t: TestContext): Promise<Open> {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  let version = 1;
  t.mock.method(globalThis, "fetch", async () => {
    t.mock.timers.tick(10);
    return Response.json({
      libraryVersion: String(version),
      inbox: 0,
      running: [],
      waiting: 0,
      imports: [],
    });
  });
  const client = createQueryClient();
  const asked = { list: 0, number: 0 };
  const open = (name: "list" | "number", isLive: boolean) => {
    const queryFn = async () => {
      t.mock.timers.tick(10);
      asked[name] += 1;
      return asked[name];
    };
    const observer = new QueryObserver(client, { queryKey: [name], queryFn, meta: { isLive } });
    t.after(observer.subscribe(() => {}));
    return client.refetchQueries({ queryKey: [name] });
  };
  t.after(() => client.clear());
  await readActivity(client);
  await Promise.all([open("list", false), open("number", true)]);
  asked.list = asked.number = 0;
  const change = () => {
    version += 1;
  };
  return { client, asked, change };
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
