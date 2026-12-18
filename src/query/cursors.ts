import { createHash } from "node:crypto";

/** A page of a list. A null cursor means that nothing follows. */
export interface Page<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
}

/** The cursor of a request was not made by the list and the search that it was sent to. */
export class InvalidCursorError extends Error {
  constructor(options?: ErrorOptions) {
    super(
      "The cursor is not valid, or belongs to another search. Start again from the first page.",
      options,
    );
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

/** Whether the best match comes first, or the first name. */
export type SortOrder = "rank" | "name";

/** Where a list goes on, and in which order it began. */
export interface ListPosition {
  readonly order: SortOrder;
  readonly place: SortPlace;
}

const LIST_KEY_LENGTH = 16;

/** A short name for a list, from everything that decides what is in it. */
export function listKey(parts: readonly unknown[]): string {
  return createHash("sha256")
    .update(JSON.stringify(parts))
    .digest("base64url")
    .slice(0, LIST_KEY_LENGTH);
}

export function encodeCursor(key: string, { order, place }: ListPosition): string {
  const parts = [key, order, place.rank, place.nameKey, place.id];
  return Buffer.from(JSON.stringify(parts)).toString("base64url");
}

/** Cursors come back from outside, so one that this list did not make is refused. */
export function decodeCursor(key: string, cursor: string): ListPosition {
  let parts: unknown;
  try {
    parts = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch (cause) {
    throw new InvalidCursorError({ cause });
  }
  if (Array.isArray(parts) && parts.length === 5 && parts[0] === key) {
    const [, order, rank, nameKey, id] = parts as unknown[];
    if (
      (order === "rank" || order === "name") &&
      typeof rank === "number" &&
      typeof nameKey === "string" &&
      typeof id === "string"
    ) {
      return { order, place: { rank, nameKey, id } };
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
