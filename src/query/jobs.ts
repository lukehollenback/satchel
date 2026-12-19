import { auditStamp, type Context, touchStamp } from "../context.ts";
import { inTransaction } from "../db/database.ts";

/** How often a job may be started. Work that ended the process each time would do so forever. */
export const MAX_JOB_STARTS = 3;

export interface JobRow {
  readonly id: string;
  readonly type: string;
  readonly payload: unknown;
  /** How often it was started, with this time. */
  readonly attempts: number;
}

/**
 * Queues a job and returns its id. While a job with the same dedupe key is queued or running, that
 * job's id is returned instead, so one piece of work is never queued twice.
 */
export async function enqueueJob(
  ctx: Context,
  type: string,
  payload: unknown,
  dedupeKey: string,
): Promise<string> {
  return inTransaction(ctx, async (tx) => {
    const existing = await tx.db
      .selectFrom("jobs")
      .select("id")
      .where("dedupe_key", "=", dedupeKey)
      .where("state", "in", ["queued", "running"])
      .executeTakeFirst();
    if (existing) {
      return existing.id;
    }
    const id = tx.newId();
    await tx.db
      .insertInto("jobs")
      .values({
        id,
        type,
        payload: JSON.stringify(payload ?? null),
        dedupe_key: dedupeKey,
        ...auditStamp(tx),
      })
      .execute();
    return id;
  });
}

/**
 * Starts the count of an unfinished job again, because a person asked for its work or there is new
 * work to do. Without this, a job that a crash left behind would carry its old count into it.
 */
export async function restartJobCount(ctx: Context, dedupeKey: string): Promise<void> {
  await ctx.db
    .updateTable("jobs")
    .set({ attempts: 0, ...touchStamp(ctx) })
    .where("dedupe_key", "=", dedupeKey)
    .where("state", "in", ["queued", "running"])
    .execute();
}

/**
 * Makes sure that an unfinished job does its work with this payload and a new count of starts. One
 * that runs already may have missed the reason for it, so it is done once more after that.
 */
export async function renewJob(ctx: Context, id: string, payload: unknown): Promise<void> {
  const text = JSON.stringify(payload ?? null);
  await inTransaction(ctx, async (tx) => {
    await renewQueuedJob(tx, id, payload);
    await tx.db
      .updateTable("jobs")
      .set({ next_payload: text, ...touchStamp(tx) })
      .where("id", "=", id)
      .where("state", "=", "running")
      .execute();
  });
}

/** The same for a job that has not started. One that runs is left as it is. */
export async function renewQueuedJob(ctx: Context, id: string, payload: unknown): Promise<void> {
  await ctx.db
    .updateTable("jobs")
    .set({ payload: JSON.stringify(payload ?? null), attempts: 0, ...touchStamp(ctx) })
    .where("id", "=", id)
    .where("state", "=", "queued")
    .execute();
}

/** Queues jobs that ran and are to run once more, as new work. Returns how many there were. */
async function queueNextRuns(ctx: Context, id?: string): Promise<number> {
  const result = await ctx.db
    .updateTable("jobs")
    .set((eb) => ({
      state: "queued",
      payload: eb.ref("next_payload"),
      next_payload: null,
      attempts: 0,
      error: null,
      ...touchStamp(ctx),
    }))
    .where("next_payload", "is not", null)
    .$if(id !== undefined, (query) => query.where("id", "=", id ?? ""))
    .executeTakeFirst();
  return Number(result.numUpdatedRows);
}

/** Which jobs to look at, by their type. */
export type JobTypes =
  { readonly only: readonly string[] } | { readonly except: readonly string[] };

/**
 * Moves the oldest queued job of these types to running and counts the attempt. Null when nothing
 * is queued. A job whose stored payload cannot be decoded is failed in the same transaction and
 * skipped, so one corrupt row cannot block the queue.
 */
export async function claimNextJob(
  ctx: Context,
  types: JobTypes = { except: [] },
): Promise<JobRow | null> {
  return inTransaction(ctx, async (tx) => {
    for (;;) {
      // Ids are monotonic ULIDs, so id order is enqueue order even within one millisecond.
      const next = await tx.db
        .selectFrom("jobs")
        .select(["id", "type", "payload", "attempts"])
        .where("state", "=", "queued")
        .where((eb) =>
          "only" in types ? eb("type", "in", types.only) : eb("type", "not in", types.except),
        )
        .orderBy("id")
        .limit(1)
        .executeTakeFirst();
      if (!next) {
        return null;
      }
      const attempts = next.attempts + 1;
      let payload: unknown = null;
      try {
        payload = next.payload === null ? null : JSON.parse(next.payload);
      } catch {
        await tx.db
          .updateTable("jobs")
          .set({
            state: "failed",
            attempts,
            error: `The payload of job "${next.id}" is not valid JSON.`,
            ...touchStamp(tx),
          })
          .where("id", "=", next.id)
          .execute();
        continue;
      }
      await tx.db
        .updateTable("jobs")
        .set({ state: "running", attempts, ...touchStamp(tx) })
        .where("id", "=", next.id)
        .execute();
      return { id: next.id, type: next.type, payload, attempts };
    }
  });
}

/**
 * What a job did is stored before the job is marked as ended, so a page that loads in between still
 * shows that it runs. This tells the page to look again (AC-A24).
 */
function recordEnd(ctx: Context, id: string): Promise<void> {
  return ctx.events.record(ctx, { type: "job.ended", entity: "job", entityId: id });
}

/** Ends a job that ran, unless it is to run once more. */
export async function finishJob(ctx: Context, id: string): Promise<void> {
  await inTransaction(ctx, async (tx) => {
    if ((await queueNextRuns(tx, id)) > 0) return;
    await tx.db
      .updateTable("jobs")
      .set({ state: "done", error: null, ...touchStamp(tx) })
      .where("id", "=", id)
      .execute();
    await recordEnd(tx, id);
  });
}

/** Ends a job that failed, unless it is to run once more. */
export async function failJob(ctx: Context, id: string, error: string): Promise<void> {
  await inTransaction(ctx, async (tx) => {
    if ((await queueNextRuns(tx, id)) > 0) return;
    await tx.db
      .updateTable("jobs")
      .set({ state: "failed", error, ...touchStamp(tx) })
      .where("id", "=", id)
      .execute();
    await recordEnd(tx, id);
  });
}

/** Queues a running job again as if it had not been started, because a stop broke it off. */
export async function releaseJob(ctx: Context, id: string): Promise<void> {
  await inTransaction(ctx, async (tx) => {
    if ((await queueNextRuns(tx, id)) > 0) return;
    await tx.db
      .updateTable("jobs")
      .set((eb) => ({ state: "queued", attempts: eb("attempts", "-", 1), ...touchStamp(tx) }))
      .where("id", "=", id)
      .execute();
  });
}

/**
 * Queues jobs a previous process left running, for startup. Returns how many were queued. Their
 * count of starts stays, so that a handler can give up on one that ended the process each time.
 */
export async function requeueInterruptedJobs(ctx: Context): Promise<number> {
  return inTransaction(ctx, async (tx) => {
    const renewed = await queueNextRuns(tx);
    const result = await tx.db
      .updateTable("jobs")
      .set({ state: "queued", ...touchStamp(tx) })
      .where("state", "=", "running")
      .executeTakeFirst();
    return renewed + Number(result.numUpdatedRows);
  });
}

/**
 * Queues a failed job again, with a new count of starts. Any other state is a mistake worth failing
 * loudly on, and so is a retry of work that a newer job already covers. The caller must wake the
 * runner afterwards.
 */
export async function retryJob(ctx: Context, id: string): Promise<void> {
  await inTransaction(ctx, async (tx) => {
    const job = await tx.db
      .selectFrom("jobs")
      .select(["state", "dedupe_key"])
      .where("id", "=", id)
      .executeTakeFirst();
    if (job?.state !== "failed") {
      throw new Error(`The job "${id}" is not a failed job, so it cannot be retried.`);
    }
    const active = await tx.db
      .selectFrom("jobs")
      .select("id")
      .where("dedupe_key", "=", job.dedupe_key)
      .where("state", "in", ["queued", "running"])
      .executeTakeFirst();
    if (active) {
      throw new Error(
        `The job "${id}" cannot be retried, because the job "${active.id}" is already doing the same work.`,
      );
    }
    await tx.db
      .updateTable("jobs")
      .set({ state: "queued", attempts: 0, error: null, ...touchStamp(tx) })
      .where("id", "=", id)
      .execute();
  });
}
