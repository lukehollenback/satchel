import type { LicenseDetailsView } from "../../../src/api/contract.ts";
import { changedFields, type EditDraft, emptyDraft, endSending } from "../edit-draft.ts";
import {
  inLocalCopy,
  type KnownLicense,
  knownOf,
  type OwnChanges,
  withOwnChanges,
} from "./known-license.ts";
import { fieldsOf, type LicenseFields } from "./license-fields.ts";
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
 * Gives the same draft when nothing is to be done.
 */
export function settleDraft(draft: LicenseDraft, license: LicenseDetailsView): LicenseDraft {
  const { own, confirming } = draft;
  const learned = own === null || own.shown === license ? draft : learnOwn(draft, license);
  const isOld = confirming !== null && confirming.shown !== license;
  const current = isOld ? loseConfirmation(learned) : learned;
  const terms = dropSaved(current.terms, license.terms);
  const choices = dropOutdated(current.choices, license.uses);
  const details = current.details && dropSavedFields(current.details, fieldsOf(license));
  const isSame =
    terms === current.terms && choices === current.choices && details === current.details;
  return isSame ? current : { ...current, terms, choices, details };
}

/** Without those that say what is saved already, because they would undo a later edit (AC-U73). */
function dropSavedFields(
  details: EditDraft<LicenseFields>,
  saved: LicenseFields,
): EditDraft<LicenseFields> {
  const typed = changedFields(details, saved);
  const isSame = Object.keys(typed).length === Object.keys(details.typed).length;
  return isSame ? details : { ...details, typed };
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

/** Changes the answer or the note of a term. What was refused was what it held before. */
export function editTerm(
  draft: LicenseDraft,
  key: keyof TermDrafts,
  edit: TermDraft,
): LicenseDraft {
  const terms = { ...draft.terms, [key]: { ...draft.terms[key], ...edit } };
  return changeDetails({ ...draft, terms }, (details) => {
    const { [key]: _, ...refusals } = details.refusals;
    return { ...details, refusals };
  });
}

/** Leaves everything as it was saved (AC-U176). */
export function stopEditing(draft: LicenseDraft): LicenseDraft {
  return { ...draft, details: null, terms: {} };
}

/** The person has read what changed. */
export function dismissNews(draft: LicenseDraft, license: LicenseDetailsView): LicenseDraft {
  const known = knownOf(license);
  return { ...draft, known, decidedOn: known, refusal: null };
}

/** The page was out of date, so nothing is confirmed until the person did something about it. */
export function refuse(draft: LicenseDraft, refusal: string): LicenseDraft {
  return { ...draft, refusal, decidedOn: null };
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
