import { ApiError } from "./api.ts";
import { problemOf } from "./licenses/use-change.ts";

/**
 * What a person typed into the fields of a view and did not save yet (spec §11, "Editing on the
 * pages"). `T` has one value for each field, as the form shows it. Only fields that the person
 * changed are in it. All others follow what is saved.
 */
export interface EditDraft<T> {
  readonly typed: Partial<T>;
  /** What was saved in each of these fields when the person began to change it. */
  readonly before: Partial<T>;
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
  return { typed: {}, before: {}, isSending: false, refusals: {}, problem: null, taken: null };
}

/** The values are texts, choices and lists of them, so their JSON tells them apart. */
const isSame = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

const fieldsOf = <T>(values: Partial<T>) => Object.keys(values) as (keyof T & string)[];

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
  return {
    ...draft,
    typed: { ...draft.typed, [field]: value },
    before: { [field]: saved[field], ...draft.before } as Partial<T>,
    refusals,
    problem: null,
    taken: null,
  };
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
  const isNews = !isSame(saved[field], before[field]) && !isSame(saved[field], typed[field]);
  return field in typed && isNews ? saved[field] : undefined;
}

/** To be called when the changed fields are sent. */
export function beginSending<T>(draft: EditDraft<T>): EditDraft<T> {
  return { ...draft, isSending: true, refusals: {}, problem: null, taken: null };
}

/** Keeps what was typed after these fields were sent. Null when that is nothing, so it is done. */
export function endSending<T>(draft: EditDraft<T>, sent: Partial<T>): EditDraft<T> | null {
  const left = changedFields(draft, { ...draft.before, ...sent } as T);
  if (fieldsOf(left).length === 0) return null;
  return { ...draft, typed: left, before: { ...draft.before, ...sent }, isSending: false };
}

/** Nothing was saved, and all that was typed stays. */
export function refuse<T>(draft: EditDraft<T>, error: Error): EditDraft<T> {
  const { fields, taken } = error instanceof ApiError ? error : {};
  return {
    ...draft,
    isSending: false,
    refusals: fields ?? {},
    // `problemOf` leaves a conflict to the page, which is this form.
    problem: fields === undefined ? (problemOf(error) ?? error.message) : null,
    taken: taken ?? null,
  };
}
