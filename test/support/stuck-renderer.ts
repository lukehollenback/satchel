// Stands in for `render-process.ts`. What it does is the first line of the first file. When there
// is a second line, it is the path of a log that gets a line for each drawing.
import { appendFileSync } from "node:fs";

import type { RenderMessage } from "../../src/previews/render-process.ts";

let hasDrawn = false;

function crash(): void {
  // Windows has no signals. A program that used a wrong address ends with this code there.
  if (process.platform === "win32") process.exit(0xc0000005 | 0);
  process.kill(process.pid, "SIGSEGV");
}

process.on("message", ({ request }: RenderMessage) => {
  const [order = "", log] = (request.files[0]?.toString() ?? "").split("\n");
  if (log) appendFileSync(log, `${process.pid}\n`);
  if (order === "crash" || (order === "crash when used" && hasDrawn)) crash();
  else if (order === "leave") process.exit(3);
  // Blocks the whole process, as a drawing in sharp blocks its thread.
  else if (order === "hang") Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  else
    process.send?.({ type: "done", webp: Buffer.from(`${process.pid}`), isLast: order === "last" });
  hasDrawn = true;
});
process.on("disconnect", () => process.exit());
