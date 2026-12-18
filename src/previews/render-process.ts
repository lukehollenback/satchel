// The program that draws previews. `renderer.ts` starts it, sends one request at a time and ends
// it when it takes too long. It gets the content of the files and is not told where they are.
import { asSentence } from "../printable.ts";
import { type RenderRequest, renderPreview } from "./render.ts";

/** A `failed` file is broken, and `error` means that the machine could not do it now. */
export type RenderReply =
  | { readonly type: "done"; readonly webp: Buffer }
  | { readonly type: "failed"; readonly reason: string }
  | { readonly type: "error"; readonly message: string };

export interface RenderMessage {
  readonly request: RenderRequest;
  readonly folder: string;
}

const MAX_REASON = 300;

async function answer({ request, folder }: RenderMessage): Promise<RenderReply> {
  try {
    return { type: "done", webp: await renderPreview(request, folder) };
  } catch (error) {
    const { message, code } = error as NodeJS.ErrnoException;
    // Only an error of the system has such a code. It says nothing about the file.
    if (typeof code === "string" && /^E[A-Z]+$/.test(code)) return { type: "error", message };
    const [line = ""] = message.split("\n");
    return { type: "failed", reason: asSentence(line.slice(0, MAX_REASON).toWellFormed()) };
  }
}

// The terminal sends Ctrl-C to this process too. Satchel decides when it ends, not the terminal.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => {});
// Satchel is gone. An ordinary exit would wait for sharp to finish what it is drawing.
process.on("disconnect", () => process.kill(process.pid, "SIGKILL"));
process.on("message", async (message: RenderMessage) => {
  process.send?.(await answer(message));
});
