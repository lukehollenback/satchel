import assert from "node:assert/strict";
import { test } from "node:test";

import type { Context } from "../../src/context.ts";
import { type JobHandler, JobRunner } from "../../src/jobs/job-runner.ts";
import { claimNextJob, enqueueJob, finishJob, retryJob } from "../../src/query/jobs.ts";
import { openTestLibrary } from "../support/library.ts";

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

async function withLibrary(run: (ctx: Context) => Promise<void>): Promise<void> {
  const lib = await openTestLibrary();
  try {
    await run(lib.ctx);
  } finally {
    await lib.close();
  }
}

function jobRow(ctx: Context, id: string) {
  return ctx.db.selectFrom("jobs").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
}

async function runToIdle(
  ctx: Context,
  handlers: Readonly<Record<string, JobHandler>>,
  concurrency = 1,
): Promise<void> {
  const runner = new JobRunner({ ctx, handlers, concurrency });
  await runner.start();
  await runner.idle();
  await runner.stop();
}

test("jobs run oldest first", () =>
  withLibrary(async (ctx) => {
    const seen: unknown[] = [];
    for (const n of [1, 2, 3]) {
      await enqueueJob(ctx, "work", { n }, `key-${n}`);
    }
    await runToIdle(ctx, { work: async (payload) => void seen.push(payload) });
    assert.deepEqual(seen, [{ n: 1 }, { n: 2 }, { n: 3 }]);
  }));

test("never runs more handlers at once than the concurrency", () =>
  withLibrary(async (ctx) => {
    const gates: Deferred[] = [];
    const startWaiters: { count: number; resolve: () => void }[] = [];
    let active = 0;
    let peak = 0;
    const handler: JobHandler = async () => {
      active += 1;
      peak = Math.max(peak, active);
      const gate = deferred();
      gates.push(gate);
      for (const waiter of startWaiters) {
        if (gates.length >= waiter.count) {
          waiter.resolve();
        }
      }
      await gate.promise;
      active -= 1;
    };
    const started = (count: number): Promise<void> =>
      gates.length >= count
        ? Promise.resolve()
        : new Promise((resolve) => startWaiters.push({ count, resolve }));

    for (let n = 0; n < 5; n += 1) {
      await enqueueJob(ctx, "work", n, `key-${n}`);
    }
    const runner = new JobRunner({ ctx, handlers: { work: handler }, concurrency: 2 });
    await runner.start();
    await started(2);
    for (let n = 0; n < 5; n += 1) {
      await started(Math.min(n + 2, 5));
      gates[n]?.resolve();
    }
    await runner.idle();
    await runner.stop();
    assert.equal(peak, 2);
    assert.equal(active, 0);
  }));

test("a throwing handler fails its job with the message and the next job still runs", () =>
  withLibrary(async (ctx) => {
    const bad = await enqueueJob(ctx, "bad", null, "bad");
    const good = await enqueueJob(ctx, "good", null, "good");
    await runToIdle(ctx, {
      bad: async () => {
        throw new Error("It broke.");
      },
      good: async () => {},
    });
    const failed = await jobRow(ctx, bad);
    assert.equal(failed.state, "failed");
    assert.equal(failed.error, "It broke.");
    assert.equal(failed.attempts, 1);
    assert.equal((await jobRow(ctx, good)).state, "done");
  }));

test("a job of an unknown type fails with the type in the error", () =>
  withLibrary(async (ctx) => {
    const id = await enqueueJob(ctx, "mystery", null, "mystery");
    await runToIdle(ctx, {});
    const row = await jobRow(ctx, id);
    assert.equal(row.state, "failed");
    assert.match(row.error ?? "", /mystery/);
  }));

test("the same dedupe key gives one job until it finishes, then a new one", () =>
  withLibrary(async (ctx) => {
    const first = await enqueueJob(ctx, "work", { a: 1 }, "same");
    assert.equal(await enqueueJob(ctx, "work", { a: 2 }, "same"), first);
    assert.equal((await ctx.db.selectFrom("jobs").selectAll().execute()).length, 1);

    const claimed = await claimNextJob(ctx);
    assert.equal(await enqueueJob(ctx, "work", null, "same"), first, "a running job still dedupes");
    await finishJob(ctx, claimed?.id ?? "");
    const third = await enqueueJob(ctx, "work", null, "same");
    assert.notEqual(third, first);
    assert.equal((await ctx.db.selectFrom("jobs").selectAll().execute()).length, 2);
  }));

test("claiming marks the oldest queued job running, counts the attempt and decodes the payload", () =>
  withLibrary(async (ctx) => {
    assert.equal(await claimNextJob(ctx), null);
    const id = await enqueueJob(ctx, "work", { path: "a/b" }, "k");
    const claimed = await claimNextJob(ctx);
    assert.deepEqual(claimed, { id, type: "work", payload: { path: "a/b" }, attempts: 1 });
    assert.equal((await jobRow(ctx, id)).state, "running");
    assert.equal(await claimNextJob(ctx), null);
  }));

test("AC-A4 a job left running by a previous process runs again after start, once", () =>
  withLibrary(async (ctx) => {
    const id = await enqueueJob(ctx, "work", null, "crashy");
    await claimNextJob(ctx);
    let runs = 0;
    await runToIdle(ctx, {
      work: async () => {
        runs += 1;
      },
    });
    assert.equal(runs, 1);
    const rows = await ctx.db.selectFrom("jobs").selectAll().execute();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.id, id);
    assert.equal(rows[0]?.state, "done");
    assert.equal(rows[0]?.attempts, 2);
  }));

test("retrying a failed job runs it again, and only a failed job can be retried", () =>
  withLibrary(async (ctx) => {
    const id = await enqueueJob(ctx, "work", null, "retry");
    await assert.rejects(retryJob(ctx, id), /failed/);
    let shouldFail = true;
    const handlers = {
      work: async () => {
        if (shouldFail) {
          throw new Error("Not yet.");
        }
      },
    };
    await runToIdle(ctx, handlers);
    assert.equal((await jobRow(ctx, id)).state, "failed");

    shouldFail = false;
    await retryJob(ctx, id);
    assert.equal((await jobRow(ctx, id)).error, null);
    await runToIdle(ctx, handlers);
    assert.equal((await jobRow(ctx, id)).state, "done");
  }));

test("idle resolves only after a job enqueued by a handler has finished", () =>
  withLibrary(async (ctx) => {
    const order: string[] = [];
    const runner: JobRunner = new JobRunner({
      ctx,
      concurrency: 1,
      handlers: {
        parent: async () => {
          await enqueueJob(ctx, "child", null, "child");
          runner.wake();
          order.push("parent");
        },
        child: async () => void order.push("child"),
      },
    });
    await enqueueJob(ctx, "parent", null, "parent");
    await runner.start();
    await runner.idle();
    assert.deepEqual(order, ["parent", "child"]);
    await runner.stop();
  }));

test("a job enqueued while the runner sleeps runs after wake", () =>
  withLibrary(async (ctx) => {
    let runs = 0;
    const runner = new JobRunner({
      ctx,
      concurrency: 1,
      handlers: {
        work: async () => {
          runs += 1;
        },
      },
    });
    await runner.start();
    await runner.idle();
    await enqueueJob(ctx, "work", null, "late");
    runner.wake();
    await runner.idle();
    assert.equal(runs, 1);
    await runner.stop();
  }));

test("a job enqueued while every worker is busy runs when one frees up", () =>
  withLibrary(async (ctx) => {
    const gate = deferred();
    const entered = deferred();
    const seen: string[] = [];
    const runner = new JobRunner({
      ctx,
      concurrency: 1,
      handlers: {
        slow: async () => {
          entered.resolve();
          await gate.promise;
        },
        fast: async () => void seen.push("fast"),
      },
    });
    await enqueueJob(ctx, "slow", null, "slow");
    await runner.start();
    await entered.promise;
    await enqueueJob(ctx, "fast", null, "fast");
    runner.wake();
    gate.resolve();
    await runner.idle();
    assert.deepEqual(seen, ["fast"]);
    await runner.stop();
  }));

test("stop waits for the running handler and claims nothing more", () =>
  withLibrary(async (ctx) => {
    const gate = deferred();
    const entered = deferred();
    const first = await enqueueJob(ctx, "work", null, "first");
    const second = await enqueueJob(ctx, "work", null, "second");
    const runner = new JobRunner({
      ctx,
      concurrency: 1,
      handlers: {
        work: async () => {
          entered.resolve();
          await gate.promise;
        },
      },
    });
    await runner.start();
    await entered.promise;

    let stopped = false;
    const stopping = runner.stop().then(() => {
      stopped = true;
    });
    for (let turn = 0; turn < 5; turn += 1) {
      await Promise.resolve();
    }
    assert.equal(stopped, false);

    gate.resolve();
    await stopping;
    assert.equal((await jobRow(ctx, first)).state, "done");
    assert.equal((await jobRow(ctx, second)).state, "queued");
  }));
