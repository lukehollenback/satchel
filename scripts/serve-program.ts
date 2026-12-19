import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { createInterface } from "node:readline";

export interface ServeProgram {
  /** Where it can be reached, such as `http://127.0.0.1:50123`. */
  readonly address: string;
  /** Resolves with the next line that matches, and fails when the program ends before. */
  readonly waitForLine: (pattern: RegExp) => Promise<string>;
  readonly stop: () => Promise<void>;
}

/**
 * Starts the real `satchel serve` on a free port of this computer, for measuring. The folder has
 * `library/` and `data/` in it. The program needs the built pages.
 */
export async function startServeProgram(folder: string): Promise<ServeProgram> {
  const program = spawn(process.execPath, [join(import.meta.dirname, "../src/cli.ts"), "serve"], {
    env: {
      ...process.env,
      LIBRARY_ROOT: join(folder, "library"),
      DATA_DIR: join(folder, "data"),
      BIND: "127.0.0.1:0",
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const waitForLine = (pattern: RegExp) => waitForLineOf(program, pattern);
  const stop = async (): Promise<void> => {
    if (program.exitCode !== null) return;
    program.kill();
    await once(program, "exit");
  };
  try {
    const line = await waitForLine(/^Satchel is at /);
    return { address: line.replace("Satchel is at ", ""), waitForLine, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

function waitForLineOf(program: ChildProcess, pattern: RegExp): Promise<string> {
  if (!program.stdout) throw new Error("The program has no output.");
  const lines = createInterface({ input: program.stdout });
  return new Promise((resolve, reject) => {
    lines.on("line", (line) => {
      if (pattern.test(line)) resolve(line);
    });
    program.once("exit", () => reject(new Error("The program ended.")));
  });
}
