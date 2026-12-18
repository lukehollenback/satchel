import { useSyncExternalStore } from "react";

import type { PackChoices } from "./pack-choices.ts";
import type { TermDrafts } from "./term-drafts.ts";

/** What a person typed and chose on the page of a license, and did not save yet. */
export interface LicenseDraft {
  readonly terms: TermDrafts;
  readonly choices: PackChoices;
  /** A license text to add, and the address that it came from. */
  readonly text: string;
  readonly address: string;
  /** The name of the curated license that this one was made from just now. */
  readonly copiedFrom: string | null;
}

const EMPTY: LicenseDraft = {
  terms: {},
  choices: new Map(),
  text: "",
  address: "",
  copiedFrom: null,
};

/**
 * They are kept outside of the page, because new terms of a curated license open the page of
 * another one (AC-U31), and because a look at another page must not lose a text. They go when
 * Satchel is loaded anew.
 */
const drafts = new Map<string, LicenseDraft>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

const readDraft = (licenseId: string): LicenseDraft => drafts.get(licenseId) ?? EMPTY;

export function useLicenseDraft(licenseId: string): LicenseDraft {
  return useSyncExternalStore(subscribe, () => readDraft(licenseId));
}

export function changeDraft(
  licenseId: string,
  change: (draft: LicenseDraft) => Partial<LicenseDraft>,
): void {
  const draft = readDraft(licenseId);
  drafts.set(licenseId, { ...draft, ...change(draft) });
  for (const listener of listeners) listener();
}

/** Takes what is left of a draft to the local copy that a curated license just got. */
export function moveDraft(fromId: string, toId: string, copiedFrom: string): void {
  drafts.set(toId, { ...readDraft(fromId), copiedFrom });
  drafts.delete(fromId);
  for (const listener of listeners) listener();
}
