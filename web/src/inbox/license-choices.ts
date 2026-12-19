import { useMemo, useSyncExternalStore } from "react";

import type { InboxItemView, Licenses } from "../../../src/api/contract.ts";
import { createDrafts } from "../drafts.ts";
import { describeProblem } from "./item-actions.tsx";

export type ChooseItem = Extract<InboxItemView, { readonly type: "choose-license" }>;
export type LicenseName = Pick<Licenses["items"][number], "id" | "name">;

/** One try to give the packs a license. It goes on while other pages are shown. */
interface Attempt {
  readonly id: symbol;
  /** Something is being changed, which cannot be taken back. */
  readonly isChanging: boolean;
}

/** What a person typed and chose in "Choose License". The form is open as long as there is one. */
export interface LicenseChoice {
  /** The page on which the form is open. The page of a pack chooses for that pack alone. */
  readonly place: string;
  /** As it was when the form was opened, for when it is settled elsewhere. */
  readonly item: ChooseItem;
  /** Holds only what the person saw, so a pack that comes later is not selected. */
  readonly selected: ReadonlySet<string>;
  /** What is selected in the list of licenses, or empty. */
  readonly license: string;
  readonly name: string;
  readonly url: string;
  /** The license that was added here, which the catalog may not have yet. */
  readonly added: LicenseName | null;
  readonly attempt: Attempt | null;
  /** Why the last attempt failed. */
  readonly problem: string | null;
}

/** By the place and the key of the item (AC-U152). */
const choices = createDrafts<LicenseChoice>();

export const idOfChoice = (place: string, itemKey: string): string => `${place} ${itemKey}`;

/** Those of one page, by the key of the item. */
export function useLicenseChoices(place: string): ReadonlyMap<string, LicenseChoice> {
  const all = useSyncExternalStore(choices.subscribe, choices.getAll);
  return useMemo(() => {
    const own = [...all.values()].filter((choice) => choice.place === place);
    return new Map(own.map((choice) => [choice.item.key, choice]));
  }, [all, place]);
}

export function openChoice(place: string, item: ChooseItem): void {
  choices.put(idOfChoice(place, item.key), {
    place,
    item,
    selected: idsOf(item.packs),
    license: "",
    name: "",
    url: "",
    added: null,
    attempt: null,
    problem: null,
  });
}

export function changeChoice(id: string, part: Partial<LicenseChoice>): void {
  choices.change(id, (before) => ({ ...before, ...part }));
}

/**
 * Closes the form, and cancels an attempt with it. While something is being changed it stays open,
 * also for a click that comes before the page shows that (AC-U63).
 */
export function closeChoice(id: string): void {
  if (choices.get(id)?.attempt?.isChanging !== true) choices.drop(id);
}

export interface Trying {
  /** The person closed the form, so nothing more may be sent for it (AC-U63). */
  readonly isCancelled: () => boolean;
  /** Sends a request that changes something. Until it is answered, the form cannot be closed. */
  readonly change: <T>(send: () => Promise<T>) => Promise<T>;
}

/** Does nothing while another attempt is under way (AC-U64). */
export async function tryChoice(id: string, run: (trying: Trying) => Promise<void>): Promise<void> {
  if (choices.get(id)?.attempt !== null) return;
  const own = Symbol(id);
  const isCancelled = (): boolean => choices.get(id)?.attempt?.id !== own;
  const note = (part: Partial<LicenseChoice>): void => {
    if (!isCancelled()) changeChoice(id, part);
  };
  changeChoice(id, { attempt: { id: own, isChanging: false }, problem: null });
  try {
    await run({
      isCancelled,
      change: async (send) => {
        note({ attempt: { id: own, isChanging: true } });
        try {
          return await send();
        } finally {
          note({ attempt: { id: own, isChanging: false } });
        }
      },
    });
    note({ attempt: null });
  } catch (error) {
    note({ attempt: null, problem: describeProblem(error as Error) });
  }
}

export function idsOf(packs: ChooseItem["packs"]): ReadonlySet<string> {
  return new Set(packs.map((pack) => pack.id));
}
