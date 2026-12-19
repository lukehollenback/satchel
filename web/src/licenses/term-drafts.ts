import type { EditLicenseRequest, LicenseDetailsView } from "../../../src/api/contract.ts";
import { cleanText } from "../../../src/rules/plain-text.ts";

export type Term = LicenseDetailsView["terms"][number];
export type TermKey = Term["key"];
export type TermValue = Term["value"];

/** What a person changed on a term and did not save yet. What is left out is as it was saved. */
export interface TermDraft {
  readonly value?: TermValue;
  readonly note?: string;
}

export type TermDrafts = Readonly<Partial<Record<TermKey, TermDraft>>>;
export type TermEdits = NonNullable<EditLicenseRequest["terms"]>;

/** A note as the server keeps it. */
export function cleanNote(note: string): string {
  return cleanText(note).trim();
}

export function hasNewValue(term: Term, draft: TermDraft | undefined): boolean {
  return draft?.value !== undefined && draft.value !== term.value;
}

function hasNewNote(term: Term, draft: TermDraft | undefined): boolean {
  return draft?.note !== undefined && cleanNote(draft.note) !== (term.note ?? "");
}

export function isEdited(term: Term, draft: TermDraft | undefined): boolean {
  return hasNewValue(term, draft) || hasNewNote(term, draft);
}

/** The terms that are not as they were saved, as the server takes them. A note that stays is left out. */
export function listTermEdits(terms: readonly Term[], drafts: TermDrafts): TermEdits {
  return Object.fromEntries(
    terms.flatMap((term) => {
      const draft = drafts[term.key];
      if (!isEdited(term, draft)) return [];
      const value = draft?.value ?? term.value;
      return [[term.key, hasNewNote(term, draft) ? { value, note: draft?.note } : { value }]];
    }),
  );
}

/** The drafts without what was sent and saved. What was typed in the meantime stays. */
export function dropSent(drafts: TermDrafts, sent: TermDrafts): TermDrafts {
  return keep(drafts, (key, { value, note }) => ({
    value: value !== sent[key]?.value,
    note: note !== sent[key]?.note,
  }));
}

/**
 * The drafts without those that say what is saved already. They would undo what someone else saves
 * later (AC-U73). A note has to be the same to the letter, because a person may still be typing.
 */
export function dropSaved(drafts: TermDrafts, terms: readonly Term[]): TermDrafts {
  const byKey = new Map(terms.map((term) => [term.key, term]));
  return keep(drafts, (key, draft) => {
    const term = byKey.get(key);
    return {
      value: term !== undefined && hasNewValue(term, draft),
      note: term !== undefined && draft.note !== (term.note ?? ""),
    };
  });
}

/** Gives the same drafts when all of them stay. */
function keep(
  drafts: TermDrafts,
  isKept: (key: TermKey, draft: TermDraft) => { readonly value: boolean; readonly note: boolean },
): TermDrafts {
  let hasDropped = false;
  const left = Object.entries(drafts).flatMap(([name, draft]) => {
    const key = name as TermKey;
    const { value, note } = draft;
    const kept = isKept(key, draft);
    const rest: TermDraft = {
      ...(value === undefined || !kept.value ? {} : { value }),
      ...(note === undefined || !kept.note ? {} : { note }),
    };
    if (rest.value !== value || rest.note !== note) hasDropped = true;
    return Object.keys(rest).length === 0 ? [] : [[key, rest] as const];
  });
  return hasDropped ? Object.fromEntries(left) : drafts;
}
