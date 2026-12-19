import type { LicenseDetailsView } from "../../../src/api/contract.ts";
import {
  changedFields,
  type EditDraft,
  emptyDraft,
  endSending,
  refuse as refuseEdit,
} from "../edit-draft.ts";
import {
  inLocalCopy,
  type KnownLicense,
  knownOf,
  type OwnChanges,
  withOwnChanges,
} from "./known-license.ts";
import { fieldsOf, isSameText, type LicenseFields } from "./license-fields.ts";
import {
  choose,
  dropOutdated,
  firstChoices,
  type LicenseUse,
  type PackChoices,
} from "./pack-choices.ts";
import { dropSaved, dropSent, type TermDraft, type TermDrafts } from "./term-drafts.ts";

interface Confirming {
  /** The state that the page showed. */
  readonly shown: LicenseDetailsView;
  readonly uses: readonly LicenseUse[];
}

/** What a person knows about a license, and what they typed and chose and did not save yet. */
export interface LicenseDraft {
  /** What differs from it is told as news, until it is dismissed (AC-U72). */
  readonly known: KnownLicense;
  /**
   * The state at which the person last dismissed the news or selected a pack, or null when a change
   * was refused since. Nothing is confirmed while the license is another one.
   */
  readonly decidedOn: KnownLicense | null;
  /** Why the last change was refused, when that was because the page was out of date. */
  readonly refusal: string | null;
  readonly own: OwnChanges | null;
  /** The confirmation that was sent and has no answer yet. Nobody knows whether it was done. */
  readonly confirming: Confirming | null;
  /** The details that the person typed. Null while the license, with its terms, is only read. */
  readonly details: EditDraft<LicenseFields> | null;
  /**
   * A save ended, and the license was not read since. Then this is when it was read before. Nothing
   * can be done until it is read again, because the save may have changed it (AC-U71).
   */
  readonly readBeforeEnd: number | null;
  readonly terms: TermDrafts;
  readonly choices: PackChoices;
  /** A license text to add, and the address that it came from. */
  readonly text: string;
  readonly address: string;
  /** The curated license that this one was made from just now. */
  readonly madeFrom: { readonly name: string; readonly hadPacks: boolean } | null;
}

/** The first look at a license, which is the only time that packs are selected by themselves. */
export function firstDraft(license: LicenseDetailsView): LicenseDraft {
  const known = knownOf(license);
  return {
    known,
    decidedOn: known,
    refusal: null,
    own: null,
    confirming: null,
    details: null,
    readBeforeEnd: null,
    terms: {},
    choices: firstChoices(license.uses),
    text: "",
    address: "",
    madeFrom: null,
  };
}

/**
 * The draft beside the state of the license that is shown now. What the person changed themself is
 * known from here on, and what no longer applies is dropped, so that it cannot come back later.
 * `readAt` is when that state was read, which is another time also when nothing in it changed. Gives
 * the same draft when nothing is to be done.
 */
export function settleDraft(
  draft: LicenseDraft,
  license: LicenseDetailsView,
  readAt = 0,
): LicenseDraft {
  const { own, confirming, readBeforeEnd } = draft;
  const isReadSince = readBeforeEnd !== null && readBeforeEnd !== readAt;
  const isNew = own !== null && (own.shown !== license || isReadSince);
  const known = isNew ? learnOwn(draft, license) : draft;
  const learned = isReadSince ? unlock(known) : known;
  const isOld = confirming !== null && confirming.shown !== license;
  const current = isOld ? loseConfirmation(learned) : learned;
  // While a save is under way, what is saved is about to be another one. Who puts a value back then
  // wants the old one, so it is still to be saved.
  const isSaving = current.details?.isSending === true;
  const terms = isSaving ? current.terms : dropSaved(current.terms, license.terms);
  const choices = dropOutdated(current.choices, license.uses);
  const details =
    current.details && !isSaving
      ? keepTyped(current.details, changedFields(current.details, fieldsOf(license)))
      : current.details;
  const isSame =
    terms === current.terms && choices === current.choices && details === current.details;
  return isSame ? current : { ...current, terms, choices, details };
}

/**
 * Only with these of the typed fields. One that says what is saved already would undo a later edit
 * (AC-U73), and what was saved before it was typed is of no use without it.
 */
function keepTyped(
  details: EditDraft<LicenseFields>,
  typed: Partial<LicenseFields>,
): EditDraft<LicenseFields> {
  if (Object.keys(typed).length === Object.keys(details.typed).length) return details;
  const before = Object.entries(details.before).filter(([key]) => key in typed);
  return { ...details, typed, before: Object.fromEntries(before) };
}

/** The fields to save. */
export function listFieldEdits(
  { typed }: EditDraft<LicenseFields>,
  license: LicenseDetailsView,
): Partial<LicenseFields> {
  const saved = fieldsOf(license);
  const isEdited = ([key, text]: [string, string]): boolean =>
    !isSameText(text, saved[key as keyof LicenseFields]);
  return Object.fromEntries(Object.entries(typed).filter(isEdited));
}

/** When the person left a field, so they are not typing in it any more. */
export function leaveFields(draft: LicenseDraft, license: LicenseDetailsView): LicenseDraft {
  return changeDetails(draft, (details) =>
    details.isSending ? details : keepTyped(details, listFieldEdits(details, license)),
  );
}

/** To be called when the page has read the license again after a change of the person's own. */
export function learnOwn(draft: LicenseDraft, license: LicenseDetailsView): LicenseDraft {
  const { own, known, decidedOn, choices } = draft;
  if (own === null) return draft;
  const terms = dropSent(draft.terms, own.terms);
  const isLocalCopy = own.shown.id !== license.id;
  const learn = (state: KnownLicense): KnownLicense =>
    withOwnChanges(isLocalCopy ? inLocalCopy(state, own.shown, license) : state, own);
  return {
    ...draft,
    known: learn(known),
    decidedOn: decidedOn && learn(decidedOn),
    own: null,
    terms,
    details: leftToEdit(draft.details, terms, own),
    // Also when a pack is proposed again by now, which is how the page showed it before (AC-U71).
    choices: choose(choices, own.uses, false),
  };
}

/** The editing ends with a save, except for what was typed in the meantime. */
function leftToEdit(
  details: LicenseDraft["details"],
  terms: TermDrafts,
  sent: OwnChanges,
): LicenseDraft["details"] {
  const hasSaved = Object.keys(sent.details).length + Object.keys(sent.terms).length > 0;
  if (details === null || !hasSaved) return details;
  return (
    endSending(details, sent.details) ?? (Object.keys(terms).length === 0 ? null : emptyDraft())
  );
}

/** Everything can be done again after a save. */
function unlock(draft: LicenseDraft): LicenseDraft {
  const details = draft.details && { ...draft.details, isSending: false };
  return { ...draft, details, readBeforeEnd: null };
}

/**
 * To be called when a save ended in a way that the page has to read the license for, with the time of
 * the last read. A reason is given when there was no answer, so nobody knows whether it was done.
 */
export function endSave(
  draft: LicenseDraft,
  readBeforeEnd: number,
  reason: Error | null = null,
): LicenseDraft {
  return changeDetails({ ...draft, readBeforeEnd }, (details) =>
    reason === null ? details : { ...refuseEdit(details, reason), isSending: true },
  );
}

/** To be called when a confirmation is sent. */
export function startConfirmation(
  draft: LicenseDraft,
  shown: LicenseDetailsView,
  uses: readonly LicenseUse[],
): LicenseDraft {
  return { ...draft, confirming: { shown, uses } };
}

/** The server said no, so nothing was confirmed and the choices still hold. */
export function keepChoices(draft: LicenseDraft): LicenseDraft {
  return { ...draft, confirming: null };
}

/** The packs may have been confirmed, so the person has to select them again (AC-U71). */
export function loseConfirmation(draft: LicenseDraft): LicenseDraft {
  const { confirming, choices } = draft;
  if (confirming === null) return draft;
  return { ...draft, confirming: null, choices: choose(choices, confirming.uses, false) };
}

/**
 * What is left at a curated license when its local copy took over the packs and all that was typed
 * and chosen. A pack that comes back is news there, and is not selected (AC-U71).
 */
export function leaveCurated(draft: LicenseDraft, license: LicenseDetailsView): LicenseDraft {
  const { own, known, decidedOn } = draft;
  // The new details and terms are those of the local copy.
  const learn = (state: KnownLicense): KnownLicense => ({
    ...(own === null ? state : withOwnChanges(state, { ...own, details: {}, terms: {} })),
    uses: [],
  });
  return {
    ...firstDraft({ ...license, uses: [] }),
    known: learn(known),
    decidedOn: decidedOn && learn(decidedOn),
  };
}

/** Adds to what the person changed themself since the license was read. */
export function noteOwn(
  draft: LicenseDraft,
  shown: LicenseDetailsView,
  { details = {}, terms = {}, copyIds = [], uses = [] }: Partial<Omit<OwnChanges, "shown">>,
): LicenseDraft {
  const before = draft.own;
  return {
    ...draft,
    own: {
      shown,
      details: { ...before?.details, ...details },
      terms: { ...before?.terms, ...terms },
      copyIds: [...(before?.copyIds ?? []), ...copyIds],
      uses: [...(before?.uses ?? []), ...uses],
    },
  };
}

/** Shows the details and the terms as fields. */
export function startEditing(draft: LicenseDraft): LicenseDraft {
  return { ...draft, details: emptyDraft() };
}

/** Changes what was typed for the details, while the license is edited. */
export function changeDetails(
  draft: LicenseDraft,
  change: (details: EditDraft<LicenseFields>) => EditDraft<LicenseFields>,
): LicenseDraft {
  return draft.details === null ? draft : { ...draft, details: change(draft.details) };
}

type Sent = Pick<OwnChanges, "details" | "terms">;

/**
 * Nothing was saved, for another reason than that the page was out of date. What was changed since it
 * was sent is not what was refused, so nothing is said about it (AC-U177).
 */
export function refuseEdits(draft: LicenseDraft, error: Error, sent: Sent): LicenseDraft {
  const isAsSent = (name: string): boolean => {
    if (name in sent.details) {
      const key = name as keyof LicenseFields;
      return draft.details?.typed[key] === sent.details[key];
    }
    const key = name as keyof TermDrafts;
    const [typed, before] = [draft.terms[key], sent.terms[key]];
    return typed?.value === before?.value && typed?.note === before?.note;
  };
  return changeDetails(draft, (details) => {
    const refused = refuseEdit(details, error);
    const refusals = Object.fromEntries(
      Object.entries(refused.refusals).filter(([name]) => isAsSent(name)),
    );
    const taken = isAsSent("name") ? refused.taken : null;
    const left = { ...refused, refusals, taken };
    return hasMarks(refused) && !hasMarks(left) ? { ...left, problem: "Nothing was saved." } : left;
  });
}

/** Whether a refusal is told at one of the fields. */
export function hasMarks({ refusals, taken }: EditDraft<LicenseFields>): boolean {
  return taken !== null || Object.keys(refusals).length > 0;
}

/** Changes the answer or the note of a term. What was refused was what it held before. */
export function editTerm(
  draft: LicenseDraft,
  key: keyof TermDrafts,
  edit: TermDraft,
): LicenseDraft {
  const terms = { ...draft.terms, [key]: { ...draft.terms[key], ...edit } };
  return changeDetails({ ...draft, terms }, (details) => {
    const { [key]: _, ...refusals } = details.refusals;
    return { ...details, refusals, problem: details.taken === null ? null : details.problem };
  });
}

/** Leaves everything as it was saved (AC-U176). What is being saved cannot be taken back. */
export function stopEditing(draft: LicenseDraft): LicenseDraft {
  if (draft.details?.isSending === true) return draft;
  return { ...draft, details: null, terms: {} };
}

/** The person has read what changed. */
export function dismissNews(draft: LicenseDraft, license: LicenseDetailsView): LicenseDraft {
  const known = knownOf(license);
  return { ...draft, known, decidedOn: known, refusal: null };
}

/** The page was out of date, so nothing is confirmed until the person did something about it. */
export function refuse(draft: LicenseDraft, refusal: string): LicenseDraft {
  return { ...unlock(draft), refusal, decidedOn: null };
}

/**
 * Selects packs or deselects them. Only who selects one wants to confirm what the page shows now.
 * The news stays for them to read.
 */
export function choosePacks(
  draft: LicenseDraft,
  license: LicenseDetailsView,
  uses: readonly LicenseUse[],
  isWanted: boolean,
): LicenseDraft {
  return {
    ...draft,
    choices: choose(draft.choices, uses, isWanted),
    decidedOn: isWanted ? knownOf(license) : draft.decidedOn,
  };
}
