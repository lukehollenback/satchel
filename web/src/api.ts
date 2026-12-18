import type { ApiError as ApiErrorBody } from "../../src/api/contract.ts";
import { connection } from "./connection.ts";

const API = "/api/v1";
/** The name that the platform has for an abort because of the time. */
const TIMEOUT = "TimeoutError";

export type RefusedNames = NonNullable<ApiErrorBody["error"]["names"]>;

interface ApiErrorOptions extends ErrorOptions {
  readonly names?: RefusedNames | undefined;
}

/** A request that Satchel refused, or that got no answer. The message is for a person. */
export class ApiError extends Error {
  /** 0 when there was no answer. */
  readonly status: number;
  /** One of the codes of the contract, or `offline`. */
  readonly code: string;
  /** Names of an upload that cannot be taken, only with `names_refused`. */
  readonly names: RefusedNames | undefined;

  constructor(status: number, code: string, message: string, options: ApiErrorOptions = {}) {
    super(message, options);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.names = options.names;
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
  const limit = new AbortController();
  const timer = setTimeout(() => {
    limit.abort(new DOMException(`There was no answer in ${limitMs} ms.`, TIMEOUT));
  }, limitMs);
  const signals = signal === undefined ? [limit.signal] : [limit.signal, signal];
  try {
    return await request<T>(`${path}${query}`, { signal: AbortSignal.any(signals) });
  } catch (error) {
    if (!isOfEarlierSession(error)) throw error;
  } finally {
    clearTimeout(timer);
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
  { keepalive = false }: SendOptions = {},
): Promise<T> {
  const headers = { "Content-Type": "application/json" };
  return request<T>(path, { method, headers, body: JSON.stringify(body), keepalive });
}

interface SendOptions {
  /** Sends it also when the page is closed at that moment. */
  readonly keepalive?: boolean;
}

async function request<T>(path: string, init: RequestInit): Promise<T> {
  const turn = connection.startRequest();
  let status: number;
  let text: string;
  try {
    const response = await fetch(addressOf(path), init);
    status = response.status;
    text = await response.text();
  } catch (cause) {
    if (isGivenUp(init.signal)) throw cause;
    throw gotNoAnswer(cause);
  }
  return readAnswer<T>(turn, status, text);
}

export function addressOf(path: string): string {
  return `${API}${path}`;
}

/**
 * Gives what the server answered, or throws why it refused. What that says about the session and
 * the connection is noted. `turn` is what `connection.startRequest` gave before the request.
 */
export function readAnswer<T>(turn: number, status: number, text: string): T {
  let body: unknown;
  try {
    // Some answers say all with their status.
    body = text === "" ? undefined : JSON.parse(text);
  } catch (cause) {
    // Not JSON means that something else answered, for example a proxy in front of Satchel.
    throw gotNoAnswer(cause);
  }
  if (status >= 200 && status < 300) {
    connection.gotAccess(turn);
    // The answers are checked against the contract by the tests of the server.
    return body as T;
  }
  const error = (body as Partial<ApiErrorBody> | null | undefined)?.error;
  if (error === undefined) throw gotNoAnswer(new Error(`Something answered with ${status}.`));
  if (error.code === "login_required") connection.needsLogin(turn);
  else connection.gotRefusal();
  throw new ApiError(status, error.code, error.message, { names: error.names });
}

/** Whether the page no longer wants the answer. That says nothing about the server. */
function isGivenUp(signal: AbortSignal | null | undefined): boolean {
  return signal?.aborted === true && (signal.reason as Error | undefined)?.name !== TIMEOUT;
}

/** Notes that Satchel cannot be reached, and gives the error that says so. */
export function gotNoAnswer(cause: unknown): ApiError {
  connection.gotNoAnswer();
  return new ApiError(0, "offline", "Satchel cannot be reached. Check that it is running.", {
    cause,
  });
}
