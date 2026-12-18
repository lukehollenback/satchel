import type { ApiError as ApiErrorBody } from "../../src/api/contract.ts";
import { connection } from "./connection.ts";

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

/** Asks for something. `T` is the answer that the contract has for this path. */
export function readJson<T>(
  path: string,
  params?: URLSearchParams,
  signal?: AbortSignal,
): Promise<T> {
  const query = params === undefined || params.size === 0 ? "" : `?${params}`;
  return request<T>(`${path}${query}`, signal === undefined ? {} : { signal });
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
  let response: Response;
  try {
    response = await fetch(`${API}${path}`, init);
  } catch (cause) {
    if (init.signal?.aborted) throw cause;
    throw offline(cause);
  }
  if (response.ok) {
    connection.gotAccess();
    // The answers are checked against the contract by the tests of the server.
    return (response.status === 204 ? undefined : await response.json()) as T;
  }
  const error = await readError(response);
  if (error === null) throw offline(new Error(`Something answered with ${response.status}.`));
  if (error.code === "login_required") connection.needsLogin();
  else connection.gotRefusal();
  throw new ApiError(response.status, error.code, error.message);
}

/** Null when it was not Satchel that answered, but for example a proxy in front of it. */
async function readError(response: Response): Promise<ApiErrorBody["error"] | null> {
  try {
    return ((await response.json()) as Partial<ApiErrorBody>).error ?? null;
  } catch {
    return null;
  }
}

function offline(cause: unknown): ApiError {
  connection.gotNoAnswer();
  return new ApiError(0, "offline", "Satchel cannot be reached. Check that it is running.", {
    cause,
  });
}
