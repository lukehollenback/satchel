import type { Context } from "../context.ts";
import {
  claimNextJob,
  failJob,
  finishJob,
  type JobRow,
  requeueInterruptedJobs,
} from "../query/jobs.ts";

export type JobHandler = (payload: unknown) => Promise<void>;

export interface JobRunnerOptions {
  readonly ctx: Context;
  readonly handlers: Readonly<Record<string, JobHandler>>;
  readonly concurrency: number;
}

/**
 * Runs queued jobs in-process, at most `concurrency` at a time. It never polls: when the queue is
 * empty or the workers are full it sleeps until `wake()`, which callers invoke after enqueueing
 * and which the runner invokes itself whenever a handler finishes.
 */
export class JobRunner {
  readonly #ctx: Context;
  readonly #handlers: Readonly<Record<string, JobHandler>>;
  readonly #concurrency: number;
  readonly #running = new Set<Promise<void>>();
  #idleWaiters: (() => void)[] = [];
  #loop: Promise<void> | null = null;
  #sleeper: (() => void) | null = null;
  // Set by wake(), cleared at the start of each pass. A wake that lands while a pass is still
  // reading the queue is therefore seen before the loop goes to sleep, never lost.
  #woken = false;
  #stopped = false;

  constructor(options: JobRunnerOptions) {
    this.#ctx = options.ctx;
    this.#handlers = options.handlers;
    this.#concurrency = options.concurrency;
  }

  /** Requeues jobs a crash left running, then starts processing in the background. */
  async start(): Promise<void> {
    if (this.#loop) {
      throw new Error("The job runner is already started.");
    }
    await requeueInterruptedJobs(this.#ctx);
    this.#loop = this.#run();
  }

  /** Tells the runner the queue may have changed. Cheap and safe to call at any time. */
  wake(): void {
    this.#woken = true;
    const sleeper = this.#sleeper;
    this.#sleeper = null;
    sleeper?.();
  }

  /** Resolves when the queue is empty and no handler is running, including after a stop. */
  async idle(): Promise<void> {
    if (this.#stopped) {
      return;
    }
    const resolved = new Promise<void>((resolve) => this.#idleWaiters.push(resolve));
    // Forces a fresh look at the queue, so work enqueued without a wake() still counts.
    this.wake();
    await resolved;
  }

  /** Claims nothing further and waits for handlers already running. */
  async stop(): Promise<void> {
    this.#stopped = true;
    this.#releaseIdleWaiters();
    this.wake();
    await this.#loop;
    await Promise.all(this.#running);
  }

  async #run(): Promise<void> {
    while (!this.#stopped) {
      this.#woken = false;
      let drained = false;
      while (!this.#stopped && this.#running.size < this.#concurrency) {
        const job = await claimNextJob(this.#ctx);
        if (!job) {
          drained = true;
          break;
        }
        this.#launch(job);
      }
      if (this.#woken) {
        continue;
      }
      if (drained && this.#running.size === 0) {
        this.#releaseIdleWaiters();
      }
      await new Promise<void>((resolve) => {
        this.#sleeper = resolve;
      });
    }
  }

  #launch(job: JobRow): void {
    const work = this.#execute(job).finally(() => {
      this.#running.delete(work);
      this.wake();
    });
    this.#running.add(work);
  }

  async #execute(job: JobRow): Promise<void> {
    const handler = this.#handlers[job.type];
    if (!handler) {
      await failJob(this.#ctx, job.id, `No handler is registered for job type "${job.type}".`);
      return;
    }
    try {
      await handler(job.payload);
    } catch (error) {
      await failJob(this.#ctx, job.id, error instanceof Error ? error.message : String(error));
      return;
    }
    await finishJob(this.#ctx, job.id);
  }

  #releaseIdleWaiters(): void {
    const waiters = this.#idleWaiters;
    this.#idleWaiters = [];
    for (const resolve of waiters) {
      resolve();
    }
  }
}
