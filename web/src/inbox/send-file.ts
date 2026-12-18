import { ApiError, addressOf, gotNoAnswer, readAnswer } from "../api.ts";
import { connection } from "../connection.ts";
import type { SendOptions } from "./upload-queue.ts";

/**
 * Sends the bytes of a file, however long that takes. `fetch` does not tell how much of a body was
 * sent, so this is the one request that does not go through it.
 */
export async function sendFile(
  path: string,
  data: Blob,
  { signal, onProgress }: SendOptions,
): Promise<void> {
  signal.throwIfAborted();
  const turn = connection.startRequest();
  const request = new XMLHttpRequest();
  const stop = (): void => request.abort();
  signal.addEventListener("abort", stop, { once: true });
  try {
    const isAnswered = await new Promise<boolean>((done) => {
      request.upload.addEventListener("progress", ({ loaded }) => onProgress(loaded));
      request.addEventListener("load", () => done(true));
      request.addEventListener("error", () => done(false));
      request.addEventListener("abort", () => done(false));
      request.open("PUT", addressOf(path));
      request.setRequestHeader("Content-Type", "application/octet-stream");
      request.send(data);
    });
    signal.throwIfAborted();
    if (isAnswered) {
      readAnswer<void>(turn, request.status, request.responseText);
      return;
    }
  } finally {
    signal.removeEventListener("abort", stop);
  }
  throw await explainNoAnswer(data);
}

/** A browser ends a request in the same way when the network and when the file is gone (AC-U86). */
async function explainNoAnswer(data: Blob): Promise<ApiError> {
  try {
    await data.slice(0, 1).arrayBuffer();
  } catch (cause) {
    const message =
      "The browser cannot read this file, or it changed since you chose it. Cancel the upload and choose it again.";
    return new ApiError(0, "unreadable", message, { cause });
  }
  return gotNoAnswer(new Error("The connection ended before there was an answer."));
}
