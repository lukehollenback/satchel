import { CaptureOutdatedError, CaptureRefusedError } from "../previews/preview-store.ts";
import { FileChangedError } from "../previews/read-file.ts";
import { ArchiveStateError } from "../query/archives.ts";
import { InvalidCursorError } from "../query/cursors.ts";
import {
  EditConflictError,
  FieldsRefusedError,
  InvalidInputError,
  NameTakenError,
  NotFoundError,
} from "../query/errors.ts";
import { GroupingConflictError } from "../query/grouping-decisions.ts";
import { InboxConflictError } from "../query/inbox.ts";
import { LicenseConflictError } from "../query/license-admin.ts";
import { StoppedHalfwayError } from "../query/reviews.ts";
import {
  DiskFullError,
  NamesRefusedError,
  UploadConflictError,
  UploadNotFoundError,
  UploadTooLargeError,
} from "../uploads/errors.ts";
import type { ApiError, ErrorCode } from "./contract.ts";

export type FailureStatus =
  400 | 401 | 403 | 404 | 409 | 410 | 413 | 415 | 416 | 421 | 422 | 429 | 500 | 507;

/** What an answer can say apart from the message. The contract has what each of them means. */
type FailureDetails = Pick<ApiError["error"], "names" | "fields" | "taken">;

/** A request that is answered with an error. The message is a sentence for the person who asked. */
export class RequestFailure extends Error {
  readonly status: FailureStatus;
  readonly code: ErrorCode;
  readonly headers: Readonly<Record<string, string>>;
  readonly details: FailureDetails;

  constructor(
    status: FailureStatus,
    code: ErrorCode,
    message: string,
    headers: Readonly<Record<string, string>> = {},
    { details = {}, ...options }: ErrorOptions & { readonly details?: FailureDetails } = {},
  ) {
    super(message, options);
    this.name = "RequestFailure";
    this.status = status;
    this.code = code;
    this.headers = headers;
    this.details = details;
  }
}

type ErrorClass = abstract new (...args: never[]) => Error;

/** What the library says no with, and how the web says it. */
const KNOWN: readonly (readonly [ErrorClass, FailureStatus, ErrorCode])[] = [
  [NotFoundError, 404, "not_found"],
  [InvalidInputError, 400, "bad_request"],
  [InvalidCursorError, 400, "bad_request"],
  [EditConflictError, 409, "conflict"],
  [LicenseConflictError, 409, "conflict"],
  [InboxConflictError, 409, "conflict"],
  [GroupingConflictError, 409, "conflict"],
  [ArchiveStateError, 409, "conflict"],
  [FileChangedError, 410, "file_gone"],
  [CaptureOutdatedError, 409, "conflict"],
  [CaptureRefusedError, 422, "capture_refused"],
  [UploadNotFoundError, 404, "not_found"],
  [UploadConflictError, 409, "conflict"],
  [UploadTooLargeError, 413, "too_large"],
  [DiskFullError, 507, "disk_full"],
  // Nobody expected the cause, but the person has to know what was done.
  [StoppedHalfwayError, 500, "internal"],
];

/** How to answer an error that a person can do something about, or null for any other. */
export function toFailure(error: unknown): RequestFailure | null {
  if (error instanceof RequestFailure) return error;
  if (error instanceof NamesRefusedError) {
    const { message, items, more } = error;
    const names = { items, more };
    return new RequestFailure(
      409,
      "names_refused",
      message,
      {},
      {
        details: { names },
        cause: error,
      },
    );
  }
  if (error instanceof FieldsRefusedError) {
    const details = { fields: error.fields };
    return new RequestFailure(400, "bad_request", error.message, {}, { details, cause: error });
  }
  if (error instanceof NameTakenError) {
    const details = { taken: error.taken };
    return new RequestFailure(409, "conflict", error.message, {}, { details, cause: error });
  }
  for (const [type, status, code] of KNOWN) {
    if (error instanceof type) {
      return new RequestFailure(status, code, error.message, {}, { cause: error });
    }
  }
  return null;
}
