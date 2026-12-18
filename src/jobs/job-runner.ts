import type { Context } from "../context.ts";
import {
  claimNextJob,
  failJob,
  finishJob,
  type JobRow,
  type JobTypes,
  releaseJob,
  requeueInterruptedJobs,
} from "../query/jobs.ts";

/** What a handler is told about the job besides its payload. */
export interface JobStart {
  /** How often the job was started, with this time. More than once means that it was cut off. */
  readonly attempts: number;
  /**
   * Aborted when the runner stops. A handler that can end early rejects with its reason, and the
   * job then waits for the next start as if it had not been started. Most work just finishes.
   */
  readonly signal?: AbortSignal;
}

/** What a handler resolves to is for code that wraps it. The runner ignores it. */
export type JobHandler = (payload: unknown, start: JobStart) => Promise<unknown>;

export interface JobRunnerOptions {
  readonly ctx: Context;
  readonly handlers: Readonly<Record<string, JobHandler>>;
  readonly concurrency: number;
  /**
   * Types of jobs that mostly wait for something far away, such as a web site. They have places of
   * their own, so however many there are, the others start as if there were none (AC-L25).
   */
  readonly aside?: { readonly types: readonly string[]; readonly concurrency: number };
  /** Called once, with the first fatal error, so a dead runner is never silent. */
  readonly onFatal: (error: Error) => void;
}

/** Some places for running jobs, and which jobs may take them. */
interface Lane {
  readonly types: JobTypes;
  readonly concurrency: number;
  readonly running: Set<Promise<void>>;
}

interface IdleWaiter {
  readonly exceptAside: boolean;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
}

/**
 * Runs queued jobs in-process, at most `concurrency` at a time, and beside them those that were set
 * `aside`. Of the jobs that can take a free place, the oldest one starts first. It never polls: when
 * the queue is empty or the workers are full it sleeps until `wake()`, which callers invoke after
 * enqueueing and which the runner invokes itself whenever a handler finishes.
 *
 * A handler that throws only fails its own job. A database error in the runner's own bookkeeping
 * is fatal: the runner reports the first one to `onFatal`, claims nothing more, and rejects
 * `idle()` and `stop()` with it, after letting running handlers settle.
 */
export class JobRunner {
  readonly #ctx: Context;
  readonly #handlers: Readonly<Record<string, JobHandler>>;
  readonly #lanes: readonly Lane[];
  readonly #onFatal: (error: Error) => void;
  readonly #stopSignal = new AbortController();
  #idleWaiters: IdleWaiter[] = [];
  #loop: Promise<void> | null = null;
  #stopping: Promise<void> | null = null;
  #sleeper: (() => void) | null = null;
  #fatal: Error | null = null;
  // Set by wake(), cleared at the start of each pass. A wake that lands while a pass is still
  // reading the queue is therefore seen before the loop goes to sleep, never lost.
  #woken = false;
  #started = false;
  #stopped = false;

  constructor(options: JobRunnerOptions) {
    this.#ctx = options.ctx;
    this.#handlers = options.handlers;
    const { concurrency, aside } = options;
    const running = (): Set<Promise<void>> => new Set();
    // The first lane is the one of the ordinary jobs.
    this.#lanes = [
      { types: { except: aside?.types ?? [] }, concurrency, running: running() },
      ...(aside
        ? [{ types: { only: aside.types }, concurrency: aside.concurrency, running: running() }]
        : []),
    ];
    this.#onFatal = options.onFatal;
  }

  /** Requeues jobs a crash left running, then starts processing in the background. */
  async start(): Promise<void> {
    if (this.#started || this.#stopped) {
      throw new Error("The job runner can only be started once, and not after it was stopped.");
    }
    this.#started = true;
    try {
      await requeueInterruptedJobs(this.#ctx);
    } catch (error) {
      this.#recordFatal(error);
      throw error;
    }
    if (!this.#stopped) {
      this.#loop = this.#run();
    }
  }

  /** Tells the runner the queue may have changed. Cheap and safe to call at any time. */
  wake(): void {
    this.#woken = true;
    const sleeper = this.#sleeper;
    this.#sleeper = null;
    sleeper?.();
  }

  /**
   * Resolves when the queue is empty and no handler is running, and after a stop. With
   * `exceptAside` the jobs that were set aside do not count. Rejects with the fatal error if the
   * runner hit one.
   */
  async idle({ exceptAside = false } = {}): Promise<void> {
    if (!this.#started) {
      throw new Error("The job runner has not been started.");
    }
    if (this.#fatal) {
      throw this.#fatal;
    }
    if (this.#stopped) {
      return;
    }
    const settled = new Promise<void>((resolve, reject) =>
      this.#idleWaiters.push({ exceptAside, resolve, reject }),
    );
    // Forces a fresh look at the queue, so work enqueued without a wake() still counts.
    this.wake();
    await settled;
  }

  /**
   * Claims nothing further and waits for handlers already running. A claim already in flight still
   * completes, and its job runs before this resolves. Rejects with the fatal error, if any, once
   * everything has settled. Calling it again returns the same result.
   */
  stop(): Promise<void> {
    this.#stopping ??= this.#stop();
    return this.#stopping;
  }

  async #stop(): Promise<void> {
    this.#stopped = true;
    this.#stopSignal.abort(new Error("The job runner is stopping."));
    this.#settleIdleWaiters();
    this.wake();
    await this.#loop;
    // Launched work never rejects, so this waits for every handler without stopping early.
    await Promise.all(this.#lanes.flatMap((lane) => [...lane.running]));
    if (this.#fatal) {
      throw this.#fatal;
    }
  }

  async #run(): Promise<void> {
    try {
      while (!this.#stopped) {
        this.#woken = false;
        for (const lane of this.#lanes) await this.#fill(lane);
        if (this.#woken) {
          continue;
        }
        // A lane that runs nothing after it was filled has nothing queued either.
        const busy = this.#lanes.map((lane) => lane.running.size > 0);
        if (!busy.includes(true)) this.#settleIdleWaiters();
        else if (!busy[0]) this.#settleIdleWaiters((waiter) => waiter.exceptAside);
        await new Promise<void>((resolve) => {
          this.#sleeper = resolve;
        });
      }
    } catch (error) {
      this.#recordFatal(error);
    }
  }

  async #fill(lane: Lane): Promise<void> {
    while (!this.#stopped && lane.running.size < lane.concurrency) {
      const job = await claimNextJob(this.#ctx, lane.types);
      if (!job) return;
      this.#launch(job, lane.running);
    }
  }

  #launch(job: JobRow, running: Set<Promise<void>>): void {
    const work = this.#execute(job)
      .catch((error: unknown) => this.#recordFatal(error))
      .finally(() => {
        running.delete(work);
        this.wake();
      });
    running.add(work);
  }

  async #execute(job: JobRow): Promise<void> {
    const handler = this.#handlers[job.type];
    if (!handler) {
      await failJob(this.#ctx, job.id, `No handler is registered for job type "${job.type}".`);
      return;
    }
    const { signal } = this.#stopSignal;
    try {
      await handler(job.payload, { attempts: job.attempts, signal });
    } catch (error) {
      if (signal.aborted && error === signal.reason) {
        await releaseJob(this.#ctx, job.id);
        return;
      }
      await failJob(this.#ctx, job.id, error instanceof Error ? error.message : String(error));
      return;
    }
    await finishJob(this.#ctx, job.id);
  }

  /**
   * Keeps the first fatal error, stops claiming, and fails everything waiting on `idle()`. The
   * report comes last, so a callback that throws cannot leave a waiter hanging.
   */
  #recordFatal(error: unknown): void {
    const isFirst = this.#fatal === null;
    const fatal = error instanceof Error ? error : new Error(String(error));
    this.#fatal ??= fatal;
    this.#stopped = true;
    this.#stopSignal.abort(fatal);
    this.#settleIdleWaiters();
    this.wake();
    if (isFirst) this.#onFatal(fatal);
  }

  #settleIdleWaiters(isSettled: (waiter: IdleWaiter) => boolean = () => true): void {
    const waiters = this.#idleWaiters.filter(isSettled);
    this.#idleWaiters = this.#idleWaiters.filter((waiter) => !waiters.includes(waiter));
    for (const waiter of waiters) {
      if (this.#fatal) {
        waiter.reject(this.#fatal);
      } else {
        waiter.resolve();
      }
    }
  }
}
