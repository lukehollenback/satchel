/** A value that cannot be stored, whoever gave it. The message says what is wrong with it. */
export class InvalidInputError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "InvalidInputError";
  }
}

/** An id that nothing in the library has, or not any more. */
export class NotFoundError extends Error {
  constructor(entity: "license" | "pack" | "asset" | "archive" | "file", id: string) {
    // An asset that was open in another tab can be gone after a merge (AC-I37).
    const hint = entity === "asset" ? " It may be a part of another asset now." : "";
    super(`The ${entity} "${id}" does not exist.${hint}`);
    this.name = "NotFoundError";
  }
}
