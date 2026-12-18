// Runs the test files. The files are found here and not by the shell, because a quoted pattern
// reaches `node --test` with its quotes on Windows, matches nothing and passes with no tests.
import { spawnSync } from "node:child_process";
import { glob } from "node:fs/promises";

const named = process.argv.slice(2);
const files = [...named];
if (named.length === 0) {
  for await (const file of glob("test/**/*.test.ts")) files.push(file);
}
if (files.length === 0) {
  console.error("No test files were found, so no test ran.");
  process.exit(1);
}
const result = spawnSync(process.execPath, ["--test", ...files.sort()], { stdio: "inherit" });
process.exit(result.status ?? 1);
