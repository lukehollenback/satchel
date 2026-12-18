import { CaptureRefusedError } from "../previews/preview-store.ts";
import { FileChangedError } from "../previews/read-file.ts";
import { ArchiveStateError } from "../query/archives.ts";
import { InvalidCursorError } from "../query/cursors.ts";
import { InvalidInputError, NotFoundError } from "../query/errors.ts";
import { GroupingConflictError } from "../query/grouping-decisions.ts";
import { InboxConflictError } from "../query/inbox.ts";
import { LicenseConflictError } from "../query/license-admin.ts";
import type { ErrorCode } from "./contract.ts";

export type FailureStatus = 400 | 401 | 403 | 404 | 409 | 410 | 413 | 415 | 416 | 421 | 422 | 429;

/** A request that is answered with an error. The message is a sentence for the person who asked. */
export class RequestFailure extends Error {
  readonly status: FailureStatus;
  readonly code: ErrorCode;
  readonly headers: Readonly<Record<string, string>>;

  constructor(
    status: FailureStatus,
    code: ErrorCode,
    message: string,
    headers: Readonly<Record<string, string>> = {},
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "RequestFailure";
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

type ErrorClass = abstract new (...args: never[]) => Error;

/** What the library says no with, and how the web says it. */
const KNOWN: readonly (readonly [ErrorClass, FailureStatus, ErrorCode])[] = [
  [NotFoundError, 404, "not_found"],
  [InvalidInputError, 400, "bad_request"],
  [InvalidCursorError, 400, "bad_request"],
  [LicenseConflictError, 409, "conflict"],
  [InboxConflictError, 409, "conflict"],
  [GroupingConflictError, 409, "conflict"],
  [ArchiveStateError, 409, "conflict"],
  [FileChangedError, 410, "file_gone"],
  [CaptureRefusedError, 422, "capture_refused"],
];

/** How to answer an error that a person can do something about, or null for any other. */
export function toFailure(error: unknown): RequestFailure | null {
  if (error instanceof RequestFailure) return error;
  for (const [type, status, code] of KNOWN) {
    if (error instanceof type) {
      return new RequestFailure(status, code, error.message, {}, { cause: error });
    }
  }
  return null;
}
