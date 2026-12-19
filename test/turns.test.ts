import assert from "node:assert/strict";
import { test } from "node:test";

import { finish, inTurns, mapInSteps, type Steps } from "../src/turns.ts";

/** Keeps the thread busy for longer than a turn may take. */
function hold(): void {
  const end = performance.now() + 12;
  while (performance.now() < end);
}

test("AC-S37 work in turns lets other work in between, and its result is the same", async () => {
  function* work(): Steps<readonly number[]> {
    return yield* mapInSteps([1, 2, 3], (item) => {
      hold();
      return item * 2;
    });
  }
  const order: string[] = [];
  const working = inTurns(work()).then((result) => {
    order.push("work");
    return result;
  });
  setImmediate(() => order.push("other"));
  assert.deepEqual(await working, [2, 4, 6]);
  assert.deepEqual(order, ["other", "work"]);
  assert.deepEqual(finish(work()), [2, 4, 6]);
});

test("work in turns that fails says why", async () => {
  function* fail(): Steps<never> {
    yield;
    throw new Error("It broke.");
  }
  await assert.rejects(inTurns(fail()), /It broke/);
});
