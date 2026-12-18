import { actorLabel, auditStamp, type Context } from "../context.ts";
import { inTransaction } from "../db/database.ts";

export interface JobRow {
  readonly id: string;
  readonly type: string;
  readonly payload: unknown;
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
 * Moves the oldest queued job to running and counts the attempt. Null when nothing is queued. A job
 * whose stored payload cannot be decoded is failed in the same transaction and skipped, so one
 * corrupt row cannot block the queue.
 */
export async function claimNextJob(ctx: Context): Promise<JobRow | null> {
  return inTransaction(ctx, async (tx) => {
    for (;;) {
      // Ids are monotonic ULIDs, so id order is enqueue order even within one millisecond.
      const next = await tx.db
        .selectFrom("jobs")
        .select(["id", "type", "payload", "attempts"])
        .where("state", "=", "queued")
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
            ...touch(tx),
          })
          .where("id", "=", next.id)
          .execute();
        continue;
      }
      await tx.db
        .updateTable("jobs")
        .set({ state: "running", attempts, ...touch(tx) })
        .where("id", "=", next.id)
        .execute();
      return { id: next.id, type: next.type, payload, attempts };
    }
  });
}

export async function finishJob(ctx: Context, id: string): Promise<void> {
  await ctx.db
    .updateTable("jobs")
    .set({ state: "done", error: null, ...touch(ctx) })
    .where("id", "=", id)
    .execute();
}

export async function failJob(ctx: Context, id: string, error: string): Promise<void> {
  await ctx.db
    .updateTable("jobs")
    .set({ state: "failed", error, ...touch(ctx) })
    .where("id", "=", id)
    .execute();
}

/** Queues jobs a previous process left running, for startup. Returns how many were queued. */
export async function requeueInterruptedJobs(ctx: Context): Promise<number> {
  const result = await ctx.db
    .updateTable("jobs")
    .set({ state: "queued", ...touch(ctx) })
    .where("state", "=", "running")
    .executeTakeFirst();
  return Number(result.numUpdatedRows);
}

/**
 * Queues a failed job again. Any other state is a mistake worth failing loudly on, and so is a
 * retry of work that a newer job already covers. The caller must wake the runner afterwards.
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
      .set({ state: "queued", error: null, ...touch(tx) })
      .where("id", "=", id)
      .execute();
  });
}

function touch(ctx: Context): { updated_at: string; updated_by: string } {
  return { updated_at: ctx.now().toISOString(), updated_by: actorLabel(ctx.actor) };
}
