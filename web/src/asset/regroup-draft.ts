import { useSyncExternalStore } from "react";

import type { AssetCardView } from "../../../src/api/contract.ts";
import { createDrafts } from "../drafts.ts";

interface Sending {
  /** Whether it was sent and has no answer yet. The form can be left and opened again meanwhile. */
  readonly isSending: boolean;
  /** Why it was not done. */
  readonly problem: string | null;
}

export interface SplitDraft extends Sending {
  readonly form: "split";
  readonly fileIds: readonly string[];
  readonly name: string;
}

export type MergeChoice = Pick<AssetCardView, "id" | "name">;

export interface MergeDraft extends Sending {
  readonly form: "merge";
  readonly search: string;
  /** Those that a person chose beside the one that is open. */
  readonly added: readonly MergeChoice[];
  readonly keptId: string;
}

/** What a person chose and typed to correct which files belong together (spec §5.4, AC-U99). */
export type RegroupDraft = SplitDraft | MergeDraft;
export type RegroupForm = RegroupDraft["form"];

/** By the id of the asset whose form is open. */
const drafts = createDrafts<RegroupDraft>();

const START = { isSending: false, problem: null } as const;

/** The form that is open for an asset, if any. */
export function useRegroupDraft(assetId: string): RegroupDraft | undefined {
  return useSyncExternalStore(drafts.subscribe, () => drafts.get(assetId));
}

export function openRegroup(assetId: string, form: RegroupForm): void {
  const draft: RegroupDraft =
    form === "split"
      ? { ...START, form, fileIds: [], name: "" }
      : { ...START, form, search: "", added: [], keptId: assetId };
  drafts.put(assetId, draft);
}

/** Closes the form of this asset and of no other, whichever is open when an answer comes. */
export const closeRegroup = drafts.drop;

export function changeSplit(assetId: string, change: Partial<Omit<SplitDraft, "form">>): void {
  drafts.change(assetId, (draft) => (draft.form === "split" ? { ...draft, ...change } : draft));
}

export function changeMerge(assetId: string, change: Partial<Omit<MergeDraft, "form">>): void {
  drafts.change(assetId, (draft) => (draft.form === "merge" ? { ...draft, ...change } : draft));
}

export function noteSending(assetId: string, change: Partial<Sending>): void {
  drafts.change(assetId, (draft) => ({ ...draft, ...change }));
}
