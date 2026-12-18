import assert from "node:assert/strict";
import { test } from "node:test";

import type { Kysely } from "kysely";

import type { Context } from "../../src/context.ts";
import type { DatabaseSchema } from "../../src/db/schema.ts";
import { type JobHandler, JobRunner } from "../../src/jobs/job-runner.ts";
import {
  claimNextJob,
  enqueueJob,
  failJob,
  finishJob,
  renewJob,
  requeueInterruptedJobs,
  restartJobCount,
  retryJob,
} from "../../src/query/jobs.ts";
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

/** For runners whose test expects no fatal error: one turns into an unhandled failure. */
function failOnFatal(error: Error): void {
  throw error;
}

async function runToIdle(
  ctx: Context,
  handlers: Readonly<Record<string, JobHandler>>,
  concurrency = 1,
): Promise<void> {
  const runner = new JobRunner({ ctx, handlers, concurrency, onFatal: failOnFatal });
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
    const runner = new JobRunner({
      ctx,
      handlers: { work: handler },
      concurrency: 2,
      onFatal: failOnFatal,
    });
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

test("AC-A12 a handler is told how often its job was started, and a retry starts the count again", () =>
  withLibrary(async (ctx) => {
    const id = await enqueueJob(ctx, "work", null, "crashy");
    const told: number[] = [];
    const handlers = {
      work: async (_: unknown, { attempts }: { readonly attempts: number }) => {
        told.push(attempts);
        throw new Error("No.");
      },
    };
    for (let crash = 0; crash < 3; crash += 1) {
      await claimNextJob(ctx);
      await requeueInterruptedJobs(ctx);
    }
    await runToIdle(ctx, handlers);
    await retryJob(ctx, id);
    await runToIdle(ctx, handlers);
    assert.deepEqual(told, [4, 1]);
  }));

test("AC-A12 work that is asked for again starts its count again, also while a job of it exists", () =>
  withLibrary(async (ctx) => {
    const id = await enqueueJob(ctx, "work", null, "crashy");
    await claimNextJob(ctx);
    assert.equal(await enqueueJob(ctx, "work", null, "crashy"), id);
    assert.equal((await jobRow(ctx, id)).attempts, 1, "a scan that finds the job changes nothing");
    await restartJobCount(ctx, "crashy");
    assert.equal((await jobRow(ctx, id)).attempts, 0);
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
      onFatal: failOnFatal,
      handlers: {
        parent: async () => {
          await enqueueJob(ctx, "child", null, "child");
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
      onFatal: failOnFatal,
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
      onFatal: failOnFatal,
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
      onFatal: failOnFatal,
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

const now = new Date().toISOString();
const STAMP = { created_at: now, created_by: "x", updated_at: now, updated_by: "x" };

/**
 * A context on the same connection whose queries of the given kind throw once armed. Tests use it
 * to inject database failures without a hook in production code.
 */
function breakable(ctx: Context): {
  readonly ctx: Context;
  readonly arm: (kind: "SelectQueryNode" | "UpdateQueryNode") => void;
} {
  let armed: string | null = null;
  const db: Kysely<DatabaseSchema> = ctx.db.withPlugin({
    transformQuery(args) {
      if (args.node.kind === armed) {
        throw new Error("Injected database failure.");
      }
      return args.node;
    },
    async transformResult(args) {
      return args.result;
    },
  });
  return {
    ctx: { ...ctx, db },
    arm: (kind) => {
      armed = kind;
    },
  };
}

test("a job with a corrupt payload is failed and the queue moves on", () =>
  withLibrary(async (ctx) => {
    const bad = ctx.newId();
    await ctx.db
      .insertInto("jobs")
      .values({ id: bad, type: "work", payload: "{not json", dedupe_key: "bad", ...STAMP })
      .execute();
    const good = await enqueueJob(ctx, "work", null, "good");
    let runs = 0;
    await runToIdle(ctx, {
      work: async () => {
        runs += 1;
      },
    });
    assert.equal(runs, 1);
    const failed = await jobRow(ctx, bad);
    assert.equal(failed.state, "failed");
    assert.match(failed.error ?? "", /payload/);
    assert.equal((await jobRow(ctx, good)).state, "done");
  }));

test("a database error during a claim rejects idle and stop with that error", () =>
  withLibrary(async (ctx) => {
    const flaky = breakable(ctx);
    const fatal: string[] = [];
    const pending = deferred();
    const runner = new JobRunner({
      ctx: flaky.ctx,
      onFatal: (error) => void fatal.push(error.message),
      concurrency: 1,
      handlers: {
        work: async () => {
          flaky.arm("SelectQueryNode");
          await pending.promise;
        },
      },
    });
    await enqueueJob(ctx, "work", null, "work");
    await runner.start();
    const waiting = runner.idle();
    const outcome = assert.rejects(waiting, /Injected database failure/);
    pending.resolve();
    await outcome;
    await assert.rejects(runner.idle(), /Injected database failure/);
    await assert.rejects(runner.stop(), /Injected database failure/);
    assert.deepEqual(fatal, ["Injected database failure."]);
  }));

test("a failure while finishing a job is fatal, and stop waits for other handlers first", () =>
  withLibrary(async (ctx) => {
    const flaky = breakable(ctx);
    const fatal: string[] = [];
    const gate = deferred();
    const slowEntered = deferred();
    const runner = new JobRunner({
      ctx: flaky.ctx,
      onFatal: (error) => void fatal.push(error.message),
      concurrency: 2,
      handlers: {
        slow: async () => {
          slowEntered.resolve();
          await gate.promise;
        },
        doomed: async () => {
          flaky.arm("UpdateQueryNode");
        },
      },
    });
    await enqueueJob(ctx, "slow", null, "slow");
    await runner.start();
    await slowEntered.promise;
    const waiting = assert.rejects(runner.idle(), /Injected database failure/);
    await enqueueJob(ctx, "doomed", null, "doomed");
    runner.wake();
    await waiting;

    let settled = false;
    const stopping = assert.rejects(runner.stop(), /Injected database failure/).then(() => {
      settled = true;
    });
    for (let turn = 0; turn < 5; turn += 1) {
      await Promise.resolve();
    }
    assert.equal(settled, false);
    gate.resolve();
    await stopping;
    assert.deepEqual(fatal, ["Injected database failure."]);
  }));

test("a failure while failing a job is fatal too", () =>
  withLibrary(async (ctx) => {
    const flaky = breakable(ctx);
    const fatal: string[] = [];
    const runner = new JobRunner({
      ctx: flaky.ctx,
      onFatal: (error) => void fatal.push(error.message),
      concurrency: 1,
      handlers: {
        work: async () => {
          flaky.arm("UpdateQueryNode");
          throw new Error("Handler failed.");
        },
      },
    });
    await enqueueJob(ctx, "work", null, "work");
    await runner.start();
    await assert.rejects(runner.idle(), /Injected database failure/);
    await assert.rejects(runner.stop(), /Injected database failure/);
    assert.deepEqual(fatal, ["Injected database failure."]);
  }));

test("a handler that throws synchronously or rejects with a non-Error fails only its job", () =>
  withLibrary(async (ctx) => {
    const sync = await enqueueJob(ctx, "sync", null, "sync");
    const odd = await enqueueJob(ctx, "odd", null, "odd");
    await runToIdle(ctx, {
      sync: (() => {
        throw new Error("Thrown at once.");
      }) as JobHandler,
      odd: () => Promise.reject("just a string"),
    });
    assert.equal((await jobRow(ctx, sync)).error, "Thrown at once.");
    const row = await jobRow(ctx, odd);
    assert.equal(row.state, "failed");
    assert.equal(row.error, "just a string");
  }));

test("the runner lifecycle is strict", () =>
  withLibrary(async (ctx) => {
    const options = { ctx, handlers: {}, concurrency: 1, onFatal: failOnFatal };

    const early = new JobRunner(options);
    await assert.rejects(early.idle(), /not been started/);
    await early.stop();
    await assert.rejects(early.start(), /once/);

    const twice = new JobRunner(options);
    const first = twice.start();
    await assert.rejects(twice.start(), /once/);
    await first;
    const stopping = twice.stop();
    assert.equal(twice.stop(), stopping);
    await stopping;
    await assert.rejects(twice.start(), /once/);
    await twice.idle();
  }));

test(
  "two fatal errors are reported once, without anyone waiting on the runner",
  {
    timeout: 5000,
  },
  () =>
    withLibrary(async (ctx) => {
      const flaky = breakable(ctx);
      const fatal: string[] = [];
      const reported = deferred();
      const gate = deferred();
      const bothEntered = deferred();
      let entered = 0;
      const work: JobHandler = async () => {
        entered += 1;
        if (entered === 2) bothEntered.resolve();
        await gate.promise;
      };
      await enqueueJob(ctx, "work", null, "one");
      await enqueueJob(ctx, "work", null, "two");
      const runner = new JobRunner({
        ctx: flaky.ctx,
        concurrency: 2,
        handlers: { work },
        onFatal: (error) => {
          fatal.push(error.message);
          reported.resolve();
        },
      });
      await runner.start();
      await bothEntered.promise;
      flaky.arm("UpdateQueryNode");
      gate.resolve();
      await reported.promise;
      await assert.rejects(runner.stop(), /Injected database failure/);
      assert.deepEqual(fatal, ["Injected database failure."]);
    }),
);

test("retrying a job whose work is already queued or running is refused in plain words", () =>
  withLibrary(async (ctx) => {
    const failed = await enqueueJob(ctx, "work", null, "same");
    await claimNextJob(ctx);
    await failJob(ctx, failed, "It broke.");
    const newer = await enqueueJob(ctx, "work", null, "same");
    const refusal = new RegExp(`"${failed}" cannot be retried.*"${newer}"`);
    await assert.rejects(retryJob(ctx, failed), refusal);
    await claimNextJob(ctx);
    await assert.rejects(retryJob(ctx, failed), refusal);
    assert.equal((await jobRow(ctx, failed)).state, "failed");

    await finishJob(ctx, newer);
    await retryJob(ctx, failed);
    assert.equal((await jobRow(ctx, failed)).state, "queued");
  }));

test("AC-L25 jobs that wait for the web take no place from the others", () =>
  withLibrary(async (ctx) => {
    const gate = deferred();
    const imported = deferred();
    let reading = 0;
    let mostReading = 0;
    const order: string[] = [];
    for (let page = 0; page < 30; page += 1) {
      await enqueueJob(ctx, "slow-page", page, `page:${page}`);
    }
    const runner = new JobRunner({
      ctx,
      concurrency: 1,
      aside: { types: ["slow-page"], concurrency: 4 },
      handlers: {
        "slow-page": async () => {
          reading += 1;
          mostReading = Math.max(mostReading, reading);
          await gate.promise;
          reading -= 1;
          order.push("page");
        },
        import: async (payload) => {
          order.push(`import ${payload}`);
          if (payload === 2) imported.resolve();
        },
      },
      onFatal: failOnFatal,
    });
    await runner.start();
    await enqueueJob(ctx, "import", 1, "import:1");
    await enqueueJob(ctx, "import", 2, "import:2");
    runner.wake();
    await imported.promise;
    assert.deepEqual(order, ["import 1", "import 2"], "no page had ended");
    gate.resolve();
    await runner.idle();
    await runner.stop();
    assert.equal(order.length, 32);
    assert.equal(mostReading, 4);
  }));

test("a stop breaks off a handler that listens, and its job waits for the next start", () =>
  withLibrary(async (ctx) => {
    const started = deferred();
    const importing = deferred();
    const id = await enqueueJob(ctx, "page", null, "page");
    const failing = await enqueueJob(ctx, "import", null, "import");
    const runner = new JobRunner({
      ctx,
      concurrency: 2,
      handlers: {
        page: (_payload, { signal }) =>
          new Promise((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
            started.resolve();
          }),
        import: async (_payload, { signal }) => {
          await new Promise((resolve) => {
            signal?.addEventListener("abort", resolve);
            importing.resolve();
          });
          throw new Error("The import failed on its own.");
        },
      },
      onFatal: failOnFatal,
    });
    await runner.start();
    await Promise.all([started.promise, importing.promise]);
    await runner.stop();
    const { state, attempts, error } = await jobRow(ctx, id);
    assert.deepEqual([state, attempts, error], ["queued", 0, null]);
    assert.equal((await jobRow(ctx, failing)).error, "The import failed on its own.");

    const runs: unknown[] = [];
    await runToIdle(ctx, { page: async (_payload, start) => runs.push(start.attempts) });
    assert.deepEqual(runs, [1], "a stop does not count as a start that was cut off");
  }));

test("work that is asked for while it runs is done once more after it, also after a failure", () =>
  withLibrary(async (ctx) => {
    for (const isFailing of [false, true]) {
      const runs: unknown[] = [];
      const id = await enqueueJob(ctx, "page", "first", `page:${isFailing}`);
      await runToIdle(ctx, {
        page: async (payload, { attempts }) => {
          runs.push([payload, attempts]);
          if (payload !== "first") return;
          await renewJob(ctx, id, "second");
          await renewJob(ctx, id, "third");
          if (isFailing) throw new Error("The first one failed.");
        },
      });
      assert.deepEqual(runs, [
        ["first", 1],
        ["third", 1],
      ]);
      const { state, error } = await jobRow(ctx, id);
      assert.deepEqual([state, error], ["done", null]);
    }
  }));

test("a job that is asked for and then cut off by a kill is done once", () =>
  withLibrary(async (ctx) => {
    const id = await enqueueJob(ctx, "page", "first", "page");
    await claimNextJob(ctx);
    await renewJob(ctx, id, "second");
    const runs: unknown[] = [];
    await runToIdle(ctx, {
      page: async (payload, { attempts }) => runs.push([payload, attempts]),
    });
    assert.deepEqual(runs, [["second", 1]]);
  }));

test("the runner says when only jobs that are set aside are left", () =>
  withLibrary(async (ctx) => {
    const gate = deferred();
    const done: string[] = [];
    await enqueueJob(ctx, "slow-page", null, "page");
    await enqueueJob(ctx, "import", null, "import");
    const runner = new JobRunner({
      ctx,
      concurrency: 1,
      aside: { types: ["slow-page"], concurrency: 1 },
      handlers: {
        "slow-page": async () => {
          await gate.promise;
          done.push("page");
        },
        import: async () => done.push("import"),
      },
      onFatal: failOnFatal,
    });
    await runner.start();
    await runner.idle({ exceptAside: true });
    assert.deepEqual(done, ["import"]);
    gate.resolve();
    await runner.idle();
    assert.deepEqual(done, ["import", "page"]);
    await runner.stop();
  }));
