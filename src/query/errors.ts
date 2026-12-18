/** An id that nothing in the library has, or not any more. */
export class NotFoundError extends Error {
  constructor(entity: "license" | "pack" | "asset" | "archive" | "file", id: string) {
    super(`The ${entity} "${id}" does not exist.`);
    this.name = "NotFoundError";
  }
}
