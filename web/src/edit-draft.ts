import { ApiError } from "./api.ts";
import { problemOf } from "./licenses/use-change.ts";

/**
 * What a person typed into the fields of a view and did not save yet (spec §11, "Editing on the
 * pages"). `T` has one value for each field, as the form shows it. Only fields that the person
 * changed are in it. All others follow what is saved.
 */
export interface EditDraft<T> {
  readonly typed: Partial<T>;
  /**
   * What was saved in each of these fields when the person began to change it. One that was sent in
   * the meantime has none until `settle` sees what the server made of it.
   */
  readonly before: Partial<T>;
  /** What was typed into the list of a field, such as the tags, and not added to it yet. */
  readonly names: Readonly<Record<string, string>>;
  readonly isSending: boolean;
  /** Why the server refused what is in a field, by the name that the server has for it. */
  readonly refusals: Readonly<Record<string, string>>;
  /** Why nothing was saved, when that is about no single field. */
  readonly problem: string | null;
  /** What already has the name that was asked for. */
  readonly taken: NonNullable<ApiError["taken"]> | null;
}

/** When "Edit" was pressed and nothing was typed yet. */
export function emptyDraft<T>(): EditDraft<T> {
  return {
    typed: {},
    before: {},
    names: {},
    isSending: false,
    refusals: {},
    problem: null,
    taken: null,
  };
}

/** The values are texts, choices and lists of them, so their JSON tells them apart. */
const isSame = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

const fieldsOf = <T>(values: Partial<T>) => Object.keys(values) as (keyof T & string)[];

/** Whether something would be lost with the draft. */
export function hasTyped<T>({ typed, names }: EditDraft<T>): boolean {
  return fieldsOf(typed).length > 0 || Object.keys(names).length > 0;
}

/** What the field shows. */
export function valueIn<T, K extends keyof T>(draft: EditDraft<T>, saved: T, field: K): T[K] {
  // A key that is there has a value, which the type cannot say.
  return field in draft.typed ? (draft.typed[field] as T[K]) : saved[field];
}

/** What a refusal said about this field, and about the whole, was about what it held before. */
export function changeField<T, K extends keyof T & string>(
  draft: EditDraft<T>,
  saved: T,
  field: K,
  value: T[K],
): EditDraft<T> {
  const { [field]: _, ...refusals } = draft.refusals;
  const changed = {
    ...draft,
    typed: { ...draft.typed, [field]: value },
    before: { [field]: saved[field], ...draft.before } as Partial<T>,
    refusals,
    problem: null,
    taken: null,
  };
  return settle(changed, saved);
}

/**
 * The draft beside what is saved now. A field that says the same is forgotten, so that it follows
 * what is saved from here on and the next save does not undo somebody else's change. So are those in
 * `gone`, whose choice is not there any more. Gives the same draft when nothing is to be done.
 */
export function settle<T>(
  draft: EditDraft<T>,
  saved: T,
  gone: readonly (keyof T & string)[] = [],
): EditDraft<T> {
  // What is saved is about to be another one, and only then it can be compared.
  if (draft.isSending) return draft;
  const { typed, before, refusals } = draft;
  const fields = fieldsOf(typed);
  const left = fields.filter((f) => !isSame(typed[f], saved[f]) && !gone.includes(f));
  const isNew = left.some((field) => !(field in before));
  if (left.length === fields.length && !isNew) return draft;
  const dropped = new Set<string>(fields.filter((field) => !left.includes(field)));
  return {
    ...draft,
    typed: pick(typed, left),
    before: pick({ ...saved, ...before }, left),
    refusals: Object.fromEntries(Object.entries(refusals).filter(([field]) => !dropped.has(field))),
  };
}

const pick = <T>(values: Partial<T>, fields: readonly (keyof T & string)[]): Partial<T> =>
  Object.fromEntries(fields.map((field) => [field, values[field]])) as Partial<T>;

/** Keeps what was typed into the list of a field before it is added. */
export function typeName<T>(draft: EditDraft<T>, field: keyof T & string, text: string) {
  const { [field]: _, ...others } = draft.names;
  const names = text.trim() === "" ? others : { ...others, [field]: text };
  return { ...draft, names } satisfies EditDraft<T>;
}

/** Adds what was typed into the lists, because "Save" means all that the person sees. */
export function addNames<T>(draft: EditDraft<T>, saved: T): EditDraft<T> {
  const texts = Object.entries(draft.names) as [keyof T & string, string][];
  return texts.reduce<EditDraft<T>>(
    (before, [field, text]) => {
      const name = text.trim();
      // Only a list has such a text, which the type of the draft cannot say.
      const list = valueIn(before, saved, field) as readonly string[];
      const isThere = list.includes(name);
      return isThere
        ? before
        : changeField(before, saved, field, [...list, name] as T[typeof field]);
    },
    { ...draft, names: {} },
  );
}

/** The fields to save. One that has its saved value again is none of them (AC-D9). */
export function changedFields<T>({ typed }: EditDraft<T>, saved: T): Partial<T> {
  const changed = fieldsOf(typed).filter((field) => !isSame(typed[field], saved[field]));
  return Object.fromEntries(changed.map((field) => [field, typed[field]])) as Partial<T>;
}

/** What something else saved in a field since the person began to change it (AC-U177). */
export function newsOf<T, K extends keyof T>(
  { typed, before }: EditDraft<T>,
  saved: T,
  field: K,
): T[K] | undefined {
  if (!(field in typed) || !(field in before)) return undefined;
  const isNews = !isSame(saved[field], before[field]) && !isSame(saved[field], typed[field]);
  return isNews ? saved[field] : undefined;
}

/** To be called when the changed fields are sent. */
export function beginSending<T>(draft: EditDraft<T>): EditDraft<T> {
  return { ...draft, isSending: true, refusals: {}, problem: null, taken: null };
}

/**
 * Keeps what was typed after these fields were sent. Null when that is nothing, so it is done. What
 * the server made of them can differ, such as tags in another order, so `settle` has to see it.
 */
export function endSending<T>(draft: EditDraft<T>, sent: Partial<T>): EditDraft<T> | null {
  const typed = changedFields(draft, { ...draft.before, ...sent } as T);
  const left = { ...draft, typed, isSending: false };
  if (!hasTyped(left)) return null;
  const unsent = fieldsOf(draft.before).filter((field) => !(field in sent));
  return { ...left, before: pick(draft.before, unsent) };
}

/**
 * Nothing was saved, and all that was typed stays. `typed` is what the form has now, for one that
 * keeps more than the draft. What was refused in a field is told there while it still holds that,
 * and what nobody could type is told for the whole.
 */
export function refuse<T>(
  draft: EditDraft<T>,
  error: Error,
  sent: Readonly<Record<string, unknown>>,
  typed: Readonly<Record<string, unknown>> = draft.typed,
): EditDraft<T> {
  const { fields, taken } = error instanceof ApiError ? error : {};
  const refused = Object.entries(fields ?? {});
  const others = refused.filter(([field]) => !(field in sent)).map(([, reason]) => reason);
  const isThere = (field: string) => field in sent && isSame(typed[field], sent[field]);
  // `problemOf` leaves a conflict to the page, which is this form.
  const whole = fields === undefined ? (problemOf(error) ?? error.message) : others.join(" ");
  // That a name is taken says nothing about another one.
  const isOtherName = taken !== undefined && !isSame(typed["name"], sent["name"]);
  return {
    ...draft,
    isSending: false,
    refusals: Object.fromEntries(refused.filter(([field]) => isThere(field))),
    problem: isOtherName ? null : whole || null,
    taken: isOtherName ? null : (taken ?? null),
  };
}
