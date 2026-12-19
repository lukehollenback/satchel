import type { ApiError as ApiErrorBody } from "../../../src/api/contract.ts";
import { Slots } from "../../../src/previews/slots.ts";
import { ApiError } from "../api.ts";
import { connection } from "../connection.ts";
import { isGivenUp, isTooLate, withLimit } from "../time-limit.ts";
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

/** A drawing may take 30 seconds. After this the place goes to the next preview (AC-U104). */
const LIMIT_MS = 45_000;

/** Every failure that can pass is an `ApiError`. */
export function readPreview(
  id: string,
  size: PreviewSize,
  signal: AbortSignal,
  limitMs = LIMIT_MS,
): Promise<LoadedPreview | MissingPreview> {
  const address = `/api/v1/assets/${id}/preview?size=${size}`;
  return slots.run(signal, () => withLimit(limitMs, signal, (limited) => load(address, limited)));
}

async function load(address: string, signal: AbortSignal): Promise<LoadedPreview | MissingPreview> {
  const turn = connection.startRequest();
  let response: Response;
  try {
    // The types of Node, which check the tests, do not know the priority.
    const init = { signal, priority: "low" } as const;
    response = await fetch(address, init);
    if (response.ok) {
      const blob = await response.blob();
      const header = await blob.slice(0, WEBP_HEADER_BYTES).arrayBuffer();
      return { blob, isAnimated: isAnimatedWebp(new Uint8Array(header)) };
    }
  } catch (cause) {
    if (isGivenUp(signal)) throw cause;
    // One slow drawing does not say that the server is gone. The activity finds that out.
    if (isTooLate(signal))
      throw new ApiError(0, "offline", "The preview took too long.", { cause });
    connection.gotNoAnswer();
    throw new ApiError(0, "offline", "Satchel cannot be reached.", { cause });
  }
  const { code, message } = await readFailure(response);
  if (code === "no_preview") return { blob: null, reason: message };
  if (code === "login_required") {
    connection.needsLogin(turn);
    // It was refused for a session that a login has replaced in the meantime (AC-U46).
    if (connection.get().login === "none") return load(address, signal);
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
