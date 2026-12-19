import { useLayoutEffect, useMemo, useSyncExternalStore } from "react";

import type { LicenseDetailsView } from "../../../src/api/contract.ts";
import { createDrafts } from "../drafts.ts";
import { firstDraft, type LicenseDraft, leaveCurated, settleDraft } from "./license-draft.ts";

/**
 * By the id of the license. New terms of a curated license open the page of another one (AC-U31),
 * and a look at another page must neither lose a text nor select a pack.
 */
const drafts = createDrafts<LicenseDraft>();

/**
 * What the person knows, typed and chose, beside the state of the license that is shown now.
 * `readAt` is when that was read.
 */
export function useLicenseDraft(license: LicenseDetailsView, readAt: number): LicenseDraft {
  const { id } = license;
  const stored = useSyncExternalStore(drafts.subscribe, () => drafts.get(id));
  const draft = useMemo(
    () => (stored === undefined ? firstDraft(license) : settleDraft(stored, license, readAt)),
    [stored, license, readAt],
  );
  // Before the person can do anything on the page.
  useLayoutEffect(() => drafts.put(id, draft), [id, draft]);
  return draft;
}

/** Changes the draft of a license that was shown. The page of it may be gone by now. */
export const changeDraft = drafts.change;

/** Takes a draft to the local copy that a curated license just got. */
export function moveDraft(curated: LicenseDetailsView, toId: string): void {
  const draft = drafts.get(curated.id);
  if (draft === undefined) return;
  drafts.put(curated.id, leaveCurated(draft, curated));
  const madeFrom = { name: draft.known.details.name, hadPacks: curated.uses.length > 0 };
  drafts.put(toId, { ...draft, madeFrom });
}
