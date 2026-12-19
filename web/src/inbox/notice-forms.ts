import { useMemo, useSyncExternalStore } from "react";

import type { InboxItemView } from "../../../src/api/contract.ts";
import { createDrafts } from "../drafts.ts";
import { describeProblem } from "./item-actions.tsx";

/** One try to do what the form is for. It goes on while other pages are shown. */
export interface Attempt {
  readonly id: symbol;
  /** Something is being changed, which cannot be taken back. */
  readonly isChanging: boolean;
}

/** A notice, or something that opens the same form without one. */
type FormItem = Pick<InboxItemView, "key">;

/** What a person chose in a notice that opens in place. The form is open as long as there is one. */
export interface NoticeForm<I extends FormItem = FormItem> {
  /** The page on which the form is open. The panel of a pack decides for that pack alone. */
  readonly place: string;
  /** As it was when the form was opened, for when it is settled elsewhere. */
  readonly item: I;
  readonly attempt: Attempt | null;
  /** Why the last attempt failed. */
  readonly problem: string | null;
}

export interface Trying {
  /** The person closed the form, so nothing more may be sent for it (AC-U63). */
  readonly isCancelled: () => boolean;
  /** Sends a request that changes something. Until it is answered, the form cannot be closed. */
  readonly change: <T>(send: () => Promise<T>) => Promise<T>;
}

export interface NoticeForms<F extends NoticeForm> {
  /** Those of one page, by the key of the item. */
  readonly useOpen: (place: string) => ReadonlyMap<string, F>;
  readonly open: (form: Omit<F, "attempt" | "problem">) => void;
  readonly change: (id: string, part: Partial<F>) => void;
  /**
   * Closes the form, and cancels an attempt with it. While something is being changed it stays open,
   * also for a click that comes before the page shows that (AC-U63).
   */
  readonly close: (id: string) => void;
  /** Does nothing while another attempt is under way (AC-U64). */
  readonly attempt: (id: string, run: (trying: Trying) => Promise<void>) => Promise<void>;
}

export const idOfForm = (place: string, itemKey: string): string => `${place} ${itemKey}`;

/** The forms of one kind of notice, by the place and the key of the item (AC-U152). */
export function createNoticeForms<F extends NoticeForm>(): NoticeForms<F> {
  const forms = createDrafts<F>();
  const change = (id: string, part: Partial<F>): void =>
    forms.change(id, (before) => ({ ...before, ...part }));
  const setAttempt = (id: string, attempt: Attempt | null, problem: string | null): void =>
    forms.change(id, (before) => ({ ...before, attempt, problem }));
  return {
    useOpen: (place) => {
      const all = useSyncExternalStore(forms.subscribe, forms.getAll);
      return useMemo(() => {
        const own = [...all.values()].filter((form) => form.place === place);
        return new Map(own.map((form) => [form.item.key, form]));
      }, [all, place]);
    },
    open: (form) =>
      forms.put(idOfForm(form.place, form.item.key), {
        ...form,
        attempt: null,
        problem: null,
      } as F),
    change,
    close: (id) => {
      if (forms.get(id)?.attempt?.isChanging !== true) forms.drop(id);
    },
    attempt: async (id, run) => {
      if (forms.get(id)?.attempt !== null) return;
      const own = Symbol(id);
      const isCancelled = (): boolean => forms.get(id)?.attempt?.id !== own;
      const note = (attempt: Attempt | null, problem: string | null = null): void => {
        if (!isCancelled()) setAttempt(id, attempt, problem);
      };
      setAttempt(id, { id: own, isChanging: false }, null);
      try {
        await run({
          isCancelled,
          change: async (send) => {
            note({ id: own, isChanging: true });
            try {
              return await send();
            } finally {
              note({ id: own, isChanging: false });
            }
          },
        });
        note(null);
      } catch (error) {
        note(null, describeProblem(error as Error));
      }
    },
  };
}
