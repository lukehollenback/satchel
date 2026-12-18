// Runs the tests that need no browser. `run-browser-tests.ts` runs the others.
import { runTestFiles } from "./run-test-files.ts";

process.exitCode = await runTestFiles({
  named: process.argv.slice(2),
  pattern: "test/**/*.test.ts",
  except: "test/browser/",
});
