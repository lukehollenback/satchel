import { spawnSync } from "node:child_process";
import { glob } from "node:fs/promises";
import { sep } from "node:path";

export interface TestFiles {
  /** Files given on the command line. With any, the others are not looked for. */
  readonly named: readonly string[];
  readonly pattern: string;
  /** A folder that holds tests of another kind. */
  readonly except?: string;
}

/**
 * Runs test files and gives the exit code. The files are found here and not by the shell, because a
 * quoted pattern reaches `node --test` with its quotes on Windows, matches nothing and passes with
 * no tests.
 */
export async function runTestFiles({ named, pattern, except }: TestFiles): Promise<number> {
  const files = [...named];
  if (named.length === 0) {
    for await (const file of glob(pattern)) {
      const isOther = except !== undefined && file.split(sep).join("/").startsWith(except);
      if (!isOther) files.push(file);
    }
  }
  if (files.length === 0) {
    console.error("No test files were found, so no test ran.");
    return 1;
  }
  const result = spawnSync(process.execPath, ["--test", ...files.sort()], { stdio: "inherit" });
  return result.status ?? 1;
}
