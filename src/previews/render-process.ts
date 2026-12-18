// The program that draws previews. `renderer.ts` starts it, sends one request at a time and ends
// it when it takes too long. It gets the content of the files and is not told where they are.
import { type RenderRequest, renderPreview } from "./render.ts";
import { describeError, type RenderProblem } from "./render-outcome.ts";

/**
 * The file failed, unless this process drew another one before. What that left behind can be the
 * cause too, and only a new process can tell.
 */
export interface DoubtfulFailure {
  readonly type: "doubtful";
  readonly reason: string;
}

export type RenderReply = (
  | { readonly type: "done"; readonly webp: Buffer }
  | RenderProblem
  | DoubtfulFailure
) & {
  /** The process must not be used again. */
  readonly isLast: boolean;
};

export interface RenderMessage {
  readonly request: RenderRequest;
  readonly folder: string;
  readonly memoryLimitBytes: number;
}

/** Drawing happens on other threads, so the timer runs while they work. */
const MEMORY_CHECK_MS = 10;
/**
 * A process that still holds this part of its limit after a drawing is not used again, because the
 * next file would often have to be drawn a second time.
 */
const REUSABLE_PART = 0.5;

async function draw({ request, folder }: RenderMessage) {
  try {
    return { type: "done", webp: await renderPreview(request, folder) } as const;
  } catch (error) {
    return describeError(error);
  }
}

// The terminal sends Ctrl-C to this process too. Satchel decides when it ends, not the terminal.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => {});
// An ordinary exit would wait for sharp to finish what it is drawing.
const end = (): void => {
  process.kill(process.pid, "SIGKILL");
};
// Satchel is gone.
process.on("disconnect", end);
process.on("message", async (message: RenderMessage) => {
  const { memoryLimitBytes } = message;
  let hasAnswered = false;
  // Checking the size of an image before is not enough. An SVG can hide another one anywhere, and
  // the library that draws it has no limit (AC-Q11).
  const watch = setInterval(() => {
    if (process.memoryUsage.rss() <= memoryLimitBytes) return;
    clearInterval(watch);
    hasAnswered = true;
    const limit = Math.round(memoryLimitBytes / 1_000_000);
    const reason = `Drawing it needed more than ${limit} MB of memory.`;
    process.send?.({ type: "doubtful", reason, isLast: true } satisfies RenderReply, end);
  }, MEMORY_CHECK_MS);
  const outcome = await draw(message);
  clearInterval(watch);
  if (hasAnswered) return;
  const isLast = process.memoryUsage.rss() > memoryLimitBytes * REUSABLE_PART;
  process.send?.({ ...outcome, isLast } satisfies RenderReply);
});
