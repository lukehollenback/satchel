/** A page of a list. A null cursor means that nothing follows. */
export interface Page<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
}

/** The cursor of a request was not made by the list that it was sent to. */
export class InvalidCursorError extends Error {
  constructor(options?: ErrorOptions) {
    super("The cursor is not valid. Start again from the first page.", options);
    this.name = "InvalidCursorError";
  }
}

/** The place of an item in a list that is sorted by rank, then by name, then by id. */
export interface SortPlace {
  /** Smaller is better. 0 for every item when the list is sorted by name. */
  readonly rank: number;
  readonly nameKey: string;
  readonly id: string;
}

export function encodeCursor({ rank, nameKey, id }: SortPlace): string {
  return Buffer.from(JSON.stringify([rank, nameKey, id])).toString("base64url");
}

/** Cursors come back from outside, so anything that is not one is refused. */
export function decodeCursor(cursor: string): SortPlace {
  let parts: unknown;
  try {
    parts = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch (cause) {
    throw new InvalidCursorError({ cause });
  }
  if (Array.isArray(parts) && parts.length === 3) {
    const [rank, nameKey, id] = parts as unknown[];
    if (typeof rank === "number" && typeof nameKey === "string" && typeof id === "string") {
      return { rank, nameKey, id };
    }
  }
  throw new InvalidCursorError();
}

export function comparePlaces(a: SortPlace, b: SortPlace): number {
  return a.rank - b.rank || compareKeys(a.nameKey, b.nameKey) || compareKeys(a.id, b.id);
}

function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
