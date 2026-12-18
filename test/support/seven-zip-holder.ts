// A program for tests of how 7-Zip ends together with Satchel. It starts a 7-Zip that stays
// silent, prints its process id, and then behaves as the mode says.
//   plain    has no signal handler, like `import`.
//   graceful ignores the first SIGINT and exits at the second, like `watch`.
//   crash    throws an error that nothing catches.
import { runSevenZip } from "../../src/archive/seven-zip-process.ts";

const [tool, mode] = process.argv.slice(2);
if (tool === undefined) throw new Error("A tool is needed.");

if (mode === "graceful") {
  let signals = 0;
  process.on("SIGINT", () => {
    signals += 1;
    console.log(`signal ${signals}`);
    if (signals > 1) process.exit(1);
  });
}

const output = runSevenZip({
  tool,
  command: ["l"],
  input: "x",
  folder: process.cwd(),
  idleMs: 60_000,
  label: "x",
});
const first = await output.next();
// The pid is printed after the first output, so it is the process that is stalling.
console.log(`started ${first.done ? "none" : "ok"}`);
if (mode === "crash") throw new Error("A crash that nothing catches.");
// Keeps the program alive until a signal or the end of the test ends it.
await new Promise(() => setInterval(() => {}, 1000));
