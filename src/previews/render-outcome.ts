import { asSentence, toPrintable } from "../printable.ts";

/** What went wrong. `failed` is the fault of the file, and `error` that of the machine. */
export type RenderProblem =
  | { readonly type: "failed"; readonly reason: string }
  | { readonly type: "error"; readonly message: string };

/** How a process ended. */
export interface Ending {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

const MAX_REASON = 300;

/** The codes with which Node and zlib say that memory ran out. Those of the system start with E. */
const NO_MEMORY_CODES: ReadonlySet<string> = new Set([
  "ERR_MEMORY_ALLOCATION_FAILED",
  "Z_MEM_ERROR",
]);

/**
 * What the libraries say when memory ran out and there is no code. A message can quote the file,
 * even with line breaks, so it has to match from its start, where only names of libraries and their
 * functions stand. libheif uses its words also for its own limits, and then adds which one.
 */
const NO_MEMORY_MESSAGES: readonly RegExp[] = [
  /^Array buffer allocation failed$/,
  /^(?:Input buffer has corrupt header: )?std::bad_alloc$/,
  /^(?:Input buffer has corrupt header: )?(?:\w+\n)*(?:\w+: ){1,2}(?:(?:out of|insufficient|not enough) memory(?: ---? size == \d+MB| \(case \d+\)| \(TIFF structure\))?|memory allocation error(?:: unspecified)?)(?:\n|$)/i,
];

/** Tells whose fault an error of a drawing is, because only that of the file is remembered. */
export function describeError(error: unknown): RenderProblem {
  const message = error instanceof Error ? error.message : String(error);
  if (isFaultOfMachine(error)) return { type: "error", message };
  const [line = ""] = message.split("\n");
  const reason = toPrintable(line).slice(0, MAX_REASON).toWellFormed();
  return { type: "failed", reason: asSentence(reason) };
}

function isFaultOfMachine(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const { code } = error as NodeJS.ErrnoException;
  // Only an error of the system has such a code. Those of Node have underscores.
  if (typeof code === "string" && (/^E[A-Z]+$/.test(code) || NO_MEMORY_CODES.has(code)))
    return true;
  if (NO_MEMORY_MESSAGES.some((pattern) => pattern.test(error.message))) return true;
  return isFaultOfMachine(error.cause);
}

/** The signals of a program that did something impossible, and not of one that was told to end. */
const CRASH_SIGNALS: ReadonlySet<string | null> = new Set([
  "SIGSEGV",
  "SIGBUS",
  "SIGABRT",
  "SIGILL",
  "SIGFPE",
  "SIGTRAP",
]);

/**
 * Windows has no signals. Its exit codes for a wrong address, a wrong instruction, a division by
 * zero, a full stack, a broken heap and a program that gave up. The codes near them are no fault of
 * a file, such as those of Ctrl-C, a missing library and a lack of memory.
 */
const WINDOWS_CRASH_CODES: ReadonlySet<number> = new Set([
  0xc0000005, 0xc000001d, 0xc0000094, 0xc00000fd, 0xc0000374, 0xc0000409,
]);

/** Whether a process ended because what it drew made it crash. */
export function isCrash({ code, signal }: Ending, platform: NodeJS.Platform): boolean {
  if (platform !== "win32") return CRASH_SIGNALS.has(signal);
  return code !== null && WINDOWS_CRASH_CODES.has(code >>> 0);
}
