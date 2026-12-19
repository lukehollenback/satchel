import type { ApiError as ApiErrorBody } from "../../../src/api/contract.ts";
import { Slots } from "../../../src/previews/slots.ts";
import { ApiError } from "../api.ts";
import { connection } from "../connection.ts";
import { isAnimatedWebp, WEBP_HEADER_BYTES } from "./webp.ts";

export type PreviewSize = 256 | 1024;

export interface Size {
  readonly width: number;
  readonly height: number;
}

export interface LoadedPreview {
  readonly blob: Blob;
  readonly isAnimated: boolean;
}

/** Nothing of the asset can be shown as a picture, which stays so. */
export interface MissingPreview {
  readonly blob: null;
  /** A sentence for a person. */
  readonly reason: string;
}

/** A browser has 6 connections to a server. Some stay free, so that a search need not wait. */
const slots = new Slots(4);

/** Every failure that can pass is an `ApiError`. */
export function readPreview(
  id: string,
  size: PreviewSize,
  signal: AbortSignal,
): Promise<LoadedPreview | MissingPreview> {
  return slots.run(signal, async () => {
    const response = await ask(`/api/v1/assets/${id}/preview?size=${size}`, signal);
    if (!(response instanceof Response)) return response;
    const blob = await response.blob();
    const header = await blob.slice(0, WEBP_HEADER_BYTES).arrayBuffer();
    return { blob, isAnimated: isAnimatedWebp(new Uint8Array(header)) };
  });
}

async function ask(address: string, signal: AbortSignal): Promise<Response | MissingPreview> {
  const turn = connection.startRequest();
  let response: Response;
  try {
    // The types of Node, which check the tests, do not know the priority.
    const init = { signal, priority: "low" } as const;
    response = await fetch(address, init);
  } catch (cause) {
    if (signal.aborted) throw cause;
    connection.gotNoAnswer();
    throw new ApiError(0, "offline", "Satchel cannot be reached.", { cause });
  }
  if (response.ok) return response;
  const { code, message } = await readFailure(response);
  if (code === "no_preview") return { blob: null, reason: message };
  if (code === "login_required") {
    connection.needsLogin(turn);
    // It was refused for a session that a login has replaced in the meantime (AC-U46).
    if (connection.get().login === "none") return ask(address, signal);
  }
  throw new ApiError(response.status, code, message);
}

/** A proxy in front of Satchel can answer too, and not in JSON. */
async function readFailure(response: Response): Promise<{ code: string; message: string }> {
  try {
    const { error } = (await response.json()) as ApiErrorBody;
    return error;
  } catch {
    return { code: "internal", message: `Something answered with ${response.status}.` };
  }
}
