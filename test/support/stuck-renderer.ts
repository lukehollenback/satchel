// Stands in for `render-process.ts`. What it does is the content of the first file.
import type { RenderMessage } from "../../src/previews/render-process.ts";

process.on("message", ({ request }: RenderMessage) => {
  const order = request.files[0]?.toString() ?? "";
  if (order === "crash") process.kill(process.pid, "SIGSEGV");
  else if (order === "leave") process.exit(3);
  // Blocks the whole process, as a drawing in sharp blocks its thread.
  else if (order === "hang") Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  else
    process.send?.({ type: "done", webp: Buffer.from(`${process.pid}`), isLast: order === "last" });
});
process.on("disconnect", () => process.exit());
