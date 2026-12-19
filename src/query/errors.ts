/** A value that cannot be stored, whoever gave it. The message says what is wrong with it. */
export class InvalidInputError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "InvalidInputError";
  }
}

/** The library no longer is as the person saw it, or does not allow the change. Nothing was changed. */
export class ConflictError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ConflictError";
  }
}

/** An id that nothing in the library has, or not any more. */
export class NotFoundError extends Error {
  constructor(entity: "license" | "policy" | "pack" | "asset" | "archive" | "file", id: string) {
    // An asset that was open in another tab can be gone after a merge (AC-I37).
    const hint = entity === "asset" ? " It may be a part of another asset now." : "";
    super(`The ${entity} "${id}" does not exist.${hint}`);
    this.name = "NotFoundError";
  }
}
