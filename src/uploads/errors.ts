import { InvalidInputError } from "../query/errors.ts";

/** Why a name cannot be uploaded (spec §11.3). */
export type NameProblem = "exists" | "duplicate" | "unsafe" | "hidden" | "loose";

export interface RefusedName {
  /** The path as it was announced, or for `exists` only its first part. */
  readonly path: string;
  readonly problem: NameProblem;
  /** A sentence for a person. */
  readonly message: string;
}

const MAX_NAMES_LISTED = 50;

/** Names that cannot be given in `downloads/`. The first ones are listed, the others counted. */
export class NamesRefusedError extends Error {
  readonly items: readonly RefusedName[];
  readonly more: number;

  constructor(names: readonly [RefusedName, ...RefusedName[]]) {
    const others = names.length - 1;
    const rest = others === 0 ? "" : ` ${others} more cannot be taken either.`;
    super(`${names[0].message}${rest}`);
    this.name = "NamesRefusedError";
    this.items = names.slice(0, MAX_NAMES_LISTED);
    this.more = names.length - this.items.length;
  }
}

export class UploadNotFoundError extends Error {
  constructor() {
    super(
      "Satchel does not have this upload any more. It was added or dropped, nothing arrived for an hour, or Satchel was started again.",
    );
    this.name = "UploadNotFoundError";
  }
}

/** The upload is in a state in which this cannot be done. */
export class UploadConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UploadConflictError";
  }
}

export class UploadTooLargeError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "UploadTooLargeError";
  }
}

/** The connection ended before all of a file was there, which says nothing about the file. */
export class FileBrokeOffError extends InvalidInputError {
  constructor(options: ErrorOptions) {
    super("The file broke off before all of it arrived. Send it again.", options);
    this.name = "FileBrokeOffError";
  }
}

/** A disk has no room. */
export class DiskFullError extends Error {
  constructor(message: string, options: ErrorOptions) {
    super(message, options);
    this.name = "DiskFullError";
  }
}

/** Turns what a person can do something about into a sentence, and gives back any other error. */
export function explainDiskError(error: unknown): unknown {
  switch ((error as NodeJS.ErrnoException).code) {
    case "ENOSPC":
    case "EDQUOT":
      return new DiskFullError("The disk is full, so this could not be stored.", { cause: error });
    case "EFBIG":
      return new UploadTooLargeError("The disk cannot hold a file this large.", { cause: error });
    case "ENAMETOOLONG":
      return new InvalidInputError("The path of a file is too long for the disk.");
    default:
      return error;
  }
}
