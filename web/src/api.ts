import type { ApiError as ApiErrorBody } from "../../src/api/contract.ts";
import { connection } from "./connection.ts";
import { isGivenUp, withLimit } from "./time-limit.ts";

const API = "/api/v1";

/** A request that Satchel refused, or that got no answer. The message is for a person. */
export class ApiError extends Error {
  /** 0 when there was no answer. */
  readonly status: number;
  /** One of the codes of the contract, or `offline`. */
  readonly code: string;

  constructor(status: number, code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

/** Long enough for the slowest search, and it frees the connection of a server that hangs. */
const READ_LIMIT_MS = 60_000;

/**
 * Asks for something. `T` is the answer that the contract has for this path. Without an answer in
 * time, Satchel cannot be reached (AC-U42).
 */
export async function readJson<T>(
  path: string,
  params?: URLSearchParams,
  signal?: AbortSignal,
  limitMs = READ_LIMIT_MS,
): Promise<T> {
  const query = params === undefined || params.size === 0 ? "" : `?${params}`;
  try {
    return await withLimit(limitMs, signal, (limited) =>
      request<T>(`${path}${query}`, { signal: limited }),
    );
  } catch (error) {
    if (!isOfEarlierSession(error)) throw error;
  }
  return readJson<T>(path, params, signal, limitMs);
}

/** Whether it was refused for a session that a login has replaced in the meantime (AC-U46). */
function isOfEarlierSession(error: unknown): boolean {
  const isRefused = error instanceof ApiError && error.code === "login_required";
  return isRefused && connection.get().login === "none";
}

/** Changes something. It is sent once and never again by itself (spec §11). */
export function sendJson<T = void>(
  method: "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  body: unknown,
): Promise<T> {
  const headers = { "Content-Type": "application/json" };
  return request<T>(path, { method, headers, body: JSON.stringify(body) });
}

async function request<T>(path: string, init: RequestInit): Promise<T> {
  const turn = connection.startRequest();
  let response: Response;
  let body: unknown;
  try {
    response = await fetch(`${API}${path}`, init);
    const text = await response.text();
    // Some answers say all with their status.
    body = text === "" ? undefined : JSON.parse(text);
  } catch (cause) {
    // Not JSON means that something else answered, for example a proxy in front of Satchel.
    if (isGivenUp(init.signal)) throw cause;
    throw offline(cause);
  }
  if (response.ok) {
    connection.gotAccess(turn);
    // The answers are checked against the contract by the tests of the server.
    return body as T;
  }
  const error = (body as Partial<ApiErrorBody> | null | undefined)?.error;
  if (error === undefined) throw offline(new Error(`Something answered with ${response.status}.`));
  if (error.code === "login_required") connection.needsLogin(turn);
  else connection.gotRefusal();
  throw new ApiError(response.status, error.code, error.message);
}

function offline(cause: unknown): ApiError {
  connection.gotNoAnswer();
  return new ApiError(0, "offline", "Satchel cannot be reached. Check that it is running.", {
    cause,
  });
}
