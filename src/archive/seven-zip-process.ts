import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { constants } from "node:os";
import { basename, resolve, sep } from "node:path";

import { asSentence } from "../printable.ts";
import { ArchiveError, shorten } from "./source.ts";

const MAX_MESSAGE_CHARACTERS = 65_536;
/** Why 7-Zip cannot open an archive whose names are encrypted, in the older and current wording. */
const WRONG_PASSWORD = /^Can ?not open encrypted archive\. Wrong password\?$/;

export interface SevenZipRun {
  readonly tool: string;
  readonly command: readonly string[];
  /** What names the archive to 7-Zip. Messages that repeat it are not shown. */
  readonly input: string;
  readonly folder: string;
  /** How long 7-Zip may stay silent while its output is awaited. */
  readonly idleMs: number;
  /** The archive's name for error messages. */
  readonly label: string;
}

/**
 * 7-Zip must not die of a Ctrl-C while Satchel finishes the import that is running, and it must end
 * with Satchel (spec §2).
 *
 * On POSIX, the terminal sends Ctrl-C to every process of the foreground group, so 7-Zip runs in a
 * group of its own, and Satchel ends the groups itself, when it exits or is stopped by a signal.
 * SIGKILL of Satchel cannot be answered. 7-Zip then runs on until it next writes to the pipe that
 * nobody reads, which ends it, or until it is done.
 *
 * On Windows, Ctrl-C goes to every process of the console, so 7-Zip gets a hidden console of its
 * own. The system ends it with Satchel, whatever ends Satchel, because Node puts every process that
 * is not detached into a job that closes with it. So there it must not be detached.
 */
const IS_WINDOWS = process.platform === "win32";
/**
 * The program is absent, may not be run, is no program, or is a batch file, which Node refuses to
 * run without a shell. Windows has several errors for a file that is no program, or one for another
 * processor, and Node has no name for some of them. Any other error is a problem of the machine and
 * may pass.
 */
const UNUSABLE_TOOL: ReadonlySet<string | undefined> = new Set([
  "ENOENT",
  "EACCES",
  "EFTYPE",
  "EINVAL",
  "UNKNOWN",
]);
const running = new Set<ChildProcess>();
/**
 * Closing the terminal sends SIGHUP and a quit key sends SIGQUIT. Without a handler they end
 * Satchel without its exit hook, and 7-Zip, no longer in its group, would run on.
 */
const STOPPING_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const;

function killTool(child: ChildProcess): void {
  try {
    if (!IS_WINDOWS && child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
    else child.kill("SIGKILL");
  } catch {
    // It has ended already, and then there is nothing to kill.
  }
}

function killAllTools(): void {
  for (const child of running) killTool(child);
}

/** Added once, when the first 7-Zip starts, and only on POSIX. */
function watchProcessEnd(): void {
  process.once("exit", killAllTools);
  for (const signal of STOPPING_SIGNALS) {
    const onSignal = (): void => {
      // A program that handles the signal itself, such as `watch`, decides when 7-Zip must go.
      if (process.listenerCount(signal) > 1) return;
      killAllTools();
      // With no other handler, the signal's own way of ending the program is restored.
      process.off(signal, onSignal);
      process.kill(process.pid, signal);
      // The system ignores a signal with the default action that process 1 sends itself, as in a
      // container without an init, and Satchel would go on without its 7-Zip.
      process.exit(128 + constants.signals[signal]);
    };
    process.on(signal, onSignal);
  }
}

let isWatching = false;

/** Resolves once 7-Zip runs. Some failures are thrown by `spawn`, and others arrive as an event. */
async function startTool(run: SevenZipRun) {
  // A relative tool path means relative to the server, not to the folder the tool runs in.
  const tool = run.tool.includes("/") || run.tool.includes(sep) ? resolve(run.tool) : run.tool;
  try {
    // Without stdin, a question such as a password prompt fails instead of waiting.
    const child = spawn(tool, [...run.command, "--", run.input], {
      cwd: run.folder,
      stdio: ["ignore", "pipe", "pipe"],
      detached: !IS_WINDOWS,
      windowsHide: true,
    });
    const closed = new Promise<number | null>((settle) => child.once("close", settle));
    await once(child, "spawn");
    return { child, closed };
  } catch (cause) {
    if (!UNUSABLE_TOOL.has((cause as NodeJS.ErrnoException).code)) throw cause;
    throw new ArchiveError(
      "tool_missing",
      `The 7-Zip binary "${shorten(run.tool)}" cannot be run. Check SEVENZIP_PATH.`,
      { cause },
    );
  }
}

/**
 * Runs 7-Zip without a shell and gives its output. The output only ends normally when the exit
 * code is 0. Whatever way the caller stops reading, the process is killed and gone afterwards.
 */
export async function* runSevenZip(run: SevenZipRun): AsyncGenerator<Buffer> {
  const { child, closed } = await startTool(run);
  // Killing can fail as well, and without a listener that would stop the server.
  child.on("error", () => {});
  running.add(child);
  if (!IS_WINDOWS && !isWatching) {
    isWatching = true;
    watchProcessEnd();
  }
  let messages = "";
  child.stderr.setEncoding("utf8").on("data", (text: string) => {
    if (messages.length < MAX_MESSAGE_CHARACTERS) messages += text;
  });
  try {
    const output: AsyncIterator<Buffer> = child.stdout[Symbol.asyncIterator]();
    for (;;) {
      const next = await withinIdleLimit(output.next(), run);
      if (next.done) break;
      yield next.value;
    }
    const exitCode = await withinIdleLimit(closed, run);
    if (exitCode !== 0) throw describeFailure(messages, exitCode, run);
  } finally {
    child.stdout.destroy();
    child.stderr.destroy();
    killTool(child);
    await closed;
    running.delete(child);
  }
}

async function withinIdleLimit<T>(waiting: Promise<T>, run: SevenZipRun): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const silence = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const message = `7-Zip stopped responding while reading "${shorten(run.label)}".`;
      reject(new ArchiveError("corrupt", message));
    }, run.idleMs);
  });
  try {
    return await Promise.race([waiting, silence]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * An archive that cannot be opened gives this as the first message, before 7-Zip has read any name.
 * Later messages quote names from the archive, line breaks included, so they can say anything.
 * Listing puts the reason on the line that names the input, and extracting on the next one.
 */
function isWrongPassword([first = "", second = ""]: readonly string[], input: string): boolean {
  const start = `ERROR: ${input}`;
  if (first === start) return WRONG_PASSWORD.test(second);
  return first.startsWith(`${start} : `) && WRONG_PASSWORD.test(first.slice(start.length + 3));
}

function describeFailure(
  messages: string,
  exitCode: number | null,
  run: SevenZipRun,
): ArchiveError {
  const name = shorten(run.label);
  const lines = messages
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  if (isWrongPassword(lines, run.input)) {
    return new ArchiveError("encrypted", `"${name}" is password protected.`);
  }
  // A line can name the input, which is a link or a path that should not be shown.
  const inputName = basename(run.input);
  const detail = lines.find((line) => !/^ERRORS?:$/.test(line) && !line.includes(inputName));
  return new ArchiveError(
    "corrupt",
    asSentence(`7-Zip could not read "${name}": ${shorten(detail ?? `exit code ${exitCode}`)}`),
  );
}
