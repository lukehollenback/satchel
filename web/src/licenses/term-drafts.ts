import type { EditTermsRequest, LicenseDetailsView } from "../../../src/api/contract.ts";

export type Term = LicenseDetailsView["terms"][number];
export type TermKey = Term["key"];
export type TermValue = Term["value"];

/** What a person changed on a term and did not save yet. What is left out is as it was saved. */
export interface TermDraft {
  readonly value?: TermValue;
  readonly note?: string;
}

export type TermDrafts = Readonly<Partial<Record<TermKey, TermDraft>>>;
export type TermEdits = EditTermsRequest["terms"];

export function hasNewValue(term: Term, draft: TermDraft | undefined): boolean {
  return draft?.value !== undefined && draft.value !== term.value;
}

function hasNewNote(term: Term, draft: TermDraft | undefined): boolean {
  return draft?.note !== undefined && draft.note.trim() !== (term.note ?? "");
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

/** The drafts without what was saved. What was typed in the meantime stays. */
export function dropSent(drafts: TermDrafts, sent: TermEdits): TermDrafts {
  return Object.fromEntries(
    Object.entries(drafts).flatMap(([key, { value, note }]) => {
      const saved = sent[key as TermKey];
      const left: TermDraft = {
        ...(value === undefined || value === saved?.value ? {} : { value }),
        ...(note === undefined || note === saved?.note ? {} : { note }),
      };
      return Object.keys(left).length === 0 ? [] : [[key, left]];
    }),
  );
}
