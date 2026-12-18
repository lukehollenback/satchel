import { spawn } from "node:child_process";
import { once } from "node:events";
import { resolve, sep } from "node:path";

import { ArchiveError, shorten } from "./source.ts";

const MAX_MESSAGE_CHARACTERS = 65_536;
/** Both the older and the current wording, as the whole line and nothing else. */
const WRONG_PASSWORD = /^(?:ERROR: \S+ : )?Can ?not open encrypted archive\. Wrong password\?$/m;

export interface SevenZipRun {
  readonly tool: string;
  readonly args: readonly string[];
  readonly folder: string;
  /** How long 7-Zip may stay silent while its output is awaited. */
  readonly idleMs: number;
  /** The archive's name for error messages. */
  readonly label: string;
}

/**
 * Runs 7-Zip without a shell and gives its output. The output only ends normally when the exit
 * code is 0. Whatever way the caller stops reading, the process is killed and gone afterwards.
 */
export async function* runSevenZip(run: SevenZipRun): AsyncGenerator<Buffer> {
  // A relative tool path means relative to the server, not to the folder the tool runs in.
  const tool = run.tool.includes(sep) ? resolve(run.tool) : run.tool;
  // Without stdin, a question such as a password prompt fails instead of waiting.
  const child = spawn(tool, run.args, { cwd: run.folder, stdio: ["ignore", "pipe", "pipe"] });
  const closed = new Promise<number | null>((settle) => child.once("close", settle));
  try {
    await once(child, "spawn");
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    // Anything else, such as too many open files, is a problem of the machine and may pass.
    if (code !== "ENOENT" && code !== "EACCES") throw cause;
    throw new ArchiveError(
      "tool_missing",
      `The 7-Zip binary "${shorten(run.tool)}" cannot be run. Check SEVENZIP_PATH.`,
      { cause },
    );
  }
  // Killing can fail as well, and without a listener that would stop the server.
  child.on("error", () => {});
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
    if (exitCode !== 0) throw describeFailure(messages, exitCode, run.label);
  } finally {
    child.stdout.destroy();
    child.stderr.destroy();
    child.kill("SIGKILL");
    await closed;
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

function describeFailure(messages: string, exitCode: number | null, label: string): ArchiveError {
  const name = shorten(label);
  if (WRONG_PASSWORD.test(messages)) {
    return new ArchiveError("encrypted", `"${name}" is password protected.`);
  }
  // The first lines name the link 7-Zip was given, which would mean nothing to a reader.
  const detail = messages
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line !== "" && !/^ERRORS?:$|input\.(?:7z|rar)/.test(line));
  return new ArchiveError(
    "corrupt",
    `7-Zip could not read "${name}": ${shorten(detail ?? `exit code ${exitCode}`)}`,
  );
}
