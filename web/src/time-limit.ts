/** The name that the platform has for an abort because of the time. */
const TIMEOUT = "TimeoutError";

/** Runs `work` with a signal that also ends it when it takes too long. */
export async function withLimit<T>(
  limitMs: number,
  signal: AbortSignal | undefined,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const limit = new AbortController();
  const timer = setTimeout(() => {
    limit.abort(new DOMException(`There was no answer in ${limitMs} ms.`, TIMEOUT));
  }, limitMs);
  try {
    return await work(
      AbortSignal.any(signal === undefined ? [limit.signal] : [limit.signal, signal]),
    );
  } finally {
    clearTimeout(timer);
  }
}

const isTimeout = (signal: AbortSignal): boolean =>
  (signal.reason as Error | undefined)?.name === TIMEOUT;

/** Whether the page no longer wants the answer. That says nothing about the server. */
export function isGivenUp(signal: AbortSignal | null | undefined): boolean {
  return signal?.aborted === true && !isTimeout(signal);
}

export function isTooLate(signal: AbortSignal): boolean {
  return signal.aborted && isTimeout(signal);
}
