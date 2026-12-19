/** A value that cannot be stored, whoever gave it. The message says what is wrong with it. */
export class InvalidInputError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "InvalidInputError";
  }
}

/** Fields of an edit that are not valid, by name. Nothing was changed (AC-D17). */
export class FieldsRefusedError extends InvalidInputError {
  readonly fields: Readonly<Record<string, string>>;

  constructor(fields: Readonly<Record<string, string>>) {
    super("Some of the values cannot be saved, so nothing was changed.");
    this.name = "FieldsRefusedError";
    this.fields = fields;
  }
}

/** What a person changes is no longer as they saw it, or does not allow it. Nothing was changed. */
export class EditConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EditConflictError";
  }
}

/** Something else has the name already. Nothing was changed. */
export class NameTakenError extends Error {
  readonly taken: { readonly id: string; readonly name: string };

  constructor(
    entity: "collection" | "vendor" | "tag" | "license" | "policy",
    name: string,
    { id, name: takenName }: { readonly id: string; readonly name: string },
  ) {
    super(
      `The name "${name}" already means the ${entity} "${takenName}". Choose another name${entity === "license" || entity === "policy" ? "" : ", or merge the two"}.`,
    );
    this.name = "NameTakenError";
    this.taken = { id, name: takenName };
  }
}

/** An id that nothing in the library has, or not any more. */
export class NotFoundError extends Error {
  constructor(
    entity:
      | "license"
      | "pack"
      | "asset"
      | "archive"
      | "file"
      | "collection"
      | "vendor"
      | "tag"
      | "policy",
    id: string,
  ) {
    // An asset that was open in another tab can be gone after a merge (AC-I37).
    const hint = entity === "asset" ? " It may be a part of another asset now." : "";
    super(`The ${entity} "${id}" does not exist.${hint}`);
    this.name = "NotFoundError";
  }
}
