import { z } from "zod";

import type { Config } from "../config.ts";
import type { Context } from "../context.ts";
import type { JobHandler } from "../jobs/job-runner.ts";
import { findArchiveOfPack } from "../query/archives.ts";
import { MAX_JOB_STARTS } from "../query/jobs.ts";
import {
  EXPORT_JOB,
  type ExportPart,
  giveWay,
  isFinished,
  recordOutcome,
  takeNextPack,
} from "../query/sidecar-exports.ts";
import { RESTORE_JOB } from "../query/sidecars.ts";
import { restorePack } from "./restore.ts";
import { exportSidecar } from "./write-sidecar.ts";

/** How long an export keeps others waiting (AC-S26). */
const TURN_MS = 2000;

const INTERRUPTED = `Satchel was interrupted ${MAX_JOB_STARTS} times while it exported the pack.`;

const RESTORE_INTERRUPTED = `The restore was interrupted ${MAX_JOB_STARTS} times and was not tried again. Restore the pack again.`;

const exportPayload = z.object({ exportId: z.string(), part: z.int() });

const restorePayload = z.object({
  packId: z.string(),
  sidecar: z.string(),
  revision: z.string(),
  together: z.array(z.string()).readonly(),
  person: z.string(),
});

export interface BackupOptions {
  /** How long an export keeps others waiting, so that tests need no long one. */
  readonly turnMs?: number;
}

/** What an export did in this turn. A later one goes on after it gave way. */
export type ExportTurn = "finished" | "gave way" | "nothing";

export type BackupHandlers = Readonly<Record<typeof EXPORT_JOB | typeof RESTORE_JOB, JobHandler>>;

/** The jobs of backups, for every command that runs jobs. */
export function createBackupHandlers(
  ctx: Context,
  config: Config,
  { turnMs = TURN_MS }: BackupOptions = {},
): BackupHandlers {
  return {
    [EXPORT_JOB]: async (payload, { attempts, signal }): Promise<ExportTurn> => {
      const work: ExportPart = exportPayload.parse(payload);
      const startedAt = performance.now();
      let isInterrupted = attempts > MAX_JOB_STARTS;
      for (;;) {
        signal?.throwIfAborted();
        const packId = await takeNextPack(ctx, work);
        if (packId === null) return (await isFinished(ctx, work)) ? "finished" : "nothing";
        // Whatever ended the process each time, it was this pack, because the others are done.
        const outcome = isInterrupted
          ? ({ is: "left_out", reason: INTERRUPTED } as const)
          : await exportSidecar(ctx, config, (await findArchiveOfPack(ctx, packId)).id);
        isInterrupted = false;
        await recordOutcome(ctx, work, packId, outcome);
        if (performance.now() - startedAt >= turnMs && (await giveWay(ctx, work))) {
          return "gave way";
        }
      }
    },
    [RESTORE_JOB]: async (payload, { attempts, signal }) => {
      signal?.throwIfAborted();
      if (attempts > MAX_JOB_STARTS) throw new Error(RESTORE_INTERRUPTED);
      const { person, ...request } = restorePayload.parse(payload);
      await restorePack(ctx, config, request, person);
    },
  };
}
