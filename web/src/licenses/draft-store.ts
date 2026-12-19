import { useLayoutEffect, useMemo, useSyncExternalStore } from "react";

import type { LicenseDetailsView } from "../../../src/api/contract.ts";
import { firstDraft, type LicenseDraft, leaveCurated, settleDraft } from "./license-draft.ts";

/**
 * They are kept outside of the page, because new terms of a curated license open the page of
 * another one (AC-U31), and because a look at another page must neither lose a text nor select a
 * pack. A logout loads Satchel anew in every tab, and so clears them (AC-U43).
 */
const drafts = new Map<string, LicenseDraft>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

function put(licenseId: string, draft: LicenseDraft): void {
  if (drafts.get(licenseId) === draft) return;
  drafts.set(licenseId, draft);
  for (const listener of listeners) listener();
}

/** What the person knows, typed and chose, beside the state of the license that is shown now. */
export function useLicenseDraft(license: LicenseDetailsView): LicenseDraft {
  const { id } = license;
  const stored = useSyncExternalStore(subscribe, () => drafts.get(id));
  const draft = useMemo(
    () => (stored === undefined ? firstDraft(license) : settleDraft(stored, license)),
    [stored, license],
  );
  // Before the person can do anything on the page.
  useLayoutEffect(() => put(id, draft), [id, draft]);
  return draft;
}

/** Changes the draft of a license that was shown. The page of it may be gone by now. */
export function changeDraft(
  licenseId: string,
  change: (draft: LicenseDraft) => LicenseDraft,
): void {
  const draft = drafts.get(licenseId);
  if (draft !== undefined) put(licenseId, change(draft));
}

/** Takes a draft to the local copy that a curated license just got. */
export function moveDraft(curated: LicenseDetailsView, toId: string): void {
  const draft = drafts.get(curated.id);
  if (draft === undefined) return;
  put(curated.id, leaveCurated(draft, curated));
  const madeFrom = { name: draft.known.name, hadPacks: curated.uses.length > 0 };
  put(toId, { ...draft, madeFrom });
}
