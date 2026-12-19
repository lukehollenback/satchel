import type { Context } from "../context.ts";
import { MAX_TAGS, TOO_MANY_TAGS } from "../rules/value-fields.ts";
import { foldName } from "../rules/words.ts";
import { EditConflictError, FieldsRefusedError } from "./errors.ts";
import { acceptGiven, type FieldEntity, findDecided, recordProvenance } from "./fields.ts";

// What all edits of a person have in common (spec §3.1).

/** Refuses an edit when the person saw something else (AC-D7). `what` names it in a sentence. */
export function assertSeen(what: string, current: string, shown: string): void {
  if (current === shown) return;
  throw new EditConflictError(
    `${what} changed since the page was opened, so nothing was saved. Look at it again.`,
  );
}

export interface Change {
  readonly from: unknown;
  readonly to: unknown;
}

type Given<T> = { readonly [K in keyof T]?: T[K] | undefined };

/**
 * The given fields that are not as they are already, each with what it was. `isSame` is for fields
 * in which two values that look different can mean the same.
 */
export function findChanges<T extends object>(
  form: T,
  given: Given<T>,
  isSame: Partial<Record<keyof T, (a: never, b: never) => boolean>> = {},
): ReadonlyMap<keyof T & string, Change> {
  const changes = new Map<keyof T & string, Change>();
  for (const field of Object.keys(given) as (keyof T & string)[]) {
    const [from, to] = [form[field], given[field]];
    if (to === undefined) continue;
    const compare = (isSame[field] ?? Object.is) as (a: unknown, b: unknown) => boolean;
    if (!compare(from, to)) changes.set(field, { from, to });
  }
  return changes;
}

/** What the record of a value is called, when it is not called like the field of the form. */
const RECORDS: Readonly<Record<string, string>> = {
  sourceUrl: "source_url",
  licenseId: "license",
  primaryFileId: "primary_file",
  isIgnored: "status",
};

/**
 * Accepts the values that a person gave back as they were, and returns their fields (AC-D19). One
 * without a record was given by nobody, and one of a person needs no accepting.
 */
export async function acceptSame(
  ctx: Context,
  entity: FieldEntity,
  id: string,
  given: Readonly<Record<string, unknown>>,
  changes: ReadonlyMap<string, Change>,
): Promise<readonly string[]> {
  const same = Object.keys(given).filter(
    (field) => given[field] !== undefined && !changes.has(field),
  );
  const recordOf = (field: string) => RECORDS[field] ?? field;
  const accepted = new Set(await acceptGiven(ctx, entity, id, same.map(recordOf)));
  // Each tag has its own record, and the list has one only when a person decided about it.
  const tags = same.includes("tags") ? given.tags : [];
  if (Array.isArray(tags) && tags.length > 0) {
    if ((await findDecided(ctx, entity, [id], "tags")).size === 0) {
      await recordProvenance(ctx, entity, [id], ["tags"]);
      accepted.add("tags");
    }
  }
  return same.filter((field) => accepted.has(recordOf(field)));
}

/** Whether two lists name the same tags, which do not differ by case or spacing. */
export function areSameTags(a: readonly string[], b: readonly string[]): boolean {
  const names = new Set(a.map(foldName));
  const others = new Set(b.map(foldName));
  return names.size === others.size && [...names].every((name) => others.has(name));
}

/**
 * What is wrong with a new list of tags. A merge can leave more than a person could type, and that
 * list can still be saved as long as no tag in it is new (AC-D20).
 */
export function checkTags(
  given: readonly string[] | undefined,
  present: readonly string[],
): Readonly<Record<string, string>> {
  if (!given || given.length <= MAX_TAGS) return {};
  const names = new Set(present.map(foldName));
  return given.every((name) => names.has(foldName(name))) ? {} : { tags: TOO_MANY_TAGS };
}

/** Whether two names mean the same collection. */
export function isSameName(a: string | null, b: string | null): boolean {
  return a === b || (a !== null && b !== null && foldName(a) === foldName(b));
}

/** Refuses an edit with all that is wrong with its fields at once. */
export function assertNoProblems(problems: Readonly<Record<string, string>>): void {
  if (Object.keys(problems).length > 0) throw new FieldsRefusedError(problems);
}

/** The new values of those changes that are plain columns, by the names of these. */
export function pickColumns<T extends string>(
  changes: ReadonlyMap<string, Change>,
  columns: Readonly<Record<T, string>>,
): Record<string, string | null> {
  return Object.fromEntries(
    Object.entries<string>(columns).flatMap(([field, column]) => {
      const change = changes.get(field);
      return change ? [[column, change.to as string | null]] : [];
    }),
  );
}

/** What the event of an edit keeps, so that a value that was replaced is not lost. */
export function describeEdit(
  changes: ReadonlyMap<string, Change>,
  accepted: readonly string[],
): {
  readonly fields: readonly string[];
  readonly changes: Readonly<Record<string, Change>>;
  readonly accepted: readonly string[];
} {
  return { fields: [...changes.keys()], changes: Object.fromEntries(changes), accepted };
}
