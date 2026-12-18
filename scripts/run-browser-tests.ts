// Runs the tests of the built pages. Without a browser it fails at once, and never skips them.
import { launchBrowser } from "../test/support/launch-browser.ts";
import { runTestFiles } from "./run-test-files.ts";

await (await launchBrowser()).close();
process.exitCode = await runTestFiles({
  named: process.argv.slice(2),
  pattern: "test/browser/**/*.test.ts",
});
