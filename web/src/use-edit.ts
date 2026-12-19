import { useLayoutEffect, useSyncExternalStore } from "react";

import type { Created } from "../../src/api/contract.ts";
import { createDrafts } from "./drafts.ts";
import {
  addNames,
  beginSending,
  changedFields,
  changeField,
  type EditDraft,
  emptyDraft,
  endSending,
  hasTyped,
  newsOf,
  refuse,
  settle,
  typeName,
  valueIn,
} from "./edit-draft.ts";
import { isOutdated, useChange } from "./licenses/use-change.ts";

/** By the id of what is edited. No two things have the same id, so one store is enough. */
const drafts = createDrafts<EditDraft<never>>();

/** The fields of a draft belong to its id, which the type of the store cannot say. */
const draftsOf = <T>() => drafts as unknown as ReturnType<typeof createDrafts<EditDraft<T>>>;

export interface EditOptions<T> {
  readonly id: string;
  /** What is saved, as the form shows it, with an empty text for none. */
  readonly saved: T;
  /** The `editRevision` of it. */
  readonly revision: string;
  /** Sends the changed fields and nothing else. Gives the id of what has them now. */
  readonly send: (changed: Partial<T>, revision: string) => Promise<Created>;
  /**
   * Comes when it was saved and before the page reads the new state. When the answer has another id,
   * the draft is there already, so a page that follows it goes on with what was typed meanwhile.
   */
  readonly onSent?: (saved: Created) => void;
  /** Those of the typed fields whose choice is not offered any more, such as a file that went away. */
  readonly goneFrom?: (typed: Partial<T>) => readonly (keyof T & string)[];
}

/** For a row of `edit-form.tsx`. */
export interface EditField<V> {
  readonly value: V;
  readonly onChange: (value: V) => void;
  /** Why the server refused it. */
  readonly problem: string | undefined;
  /** What something else saved here meanwhile. */
  readonly now: string | undefined;
}

/** For the row of a list of names, `ChipsRow`. */
export interface EditNames extends Omit<EditField<readonly string[]>, "value"> {
  readonly values: readonly string[];
  /** What was typed and not added yet. "Save" adds it. */
  readonly text: string;
  readonly onType: (text: string) => void;
}

/** The fields that are lists of names. */
type NamesIn<T> = {
  [K in keyof T & string]: T[K] extends readonly string[] ? K : never;
}[keyof T & string];

export interface Edit<T> {
  /** Whether the view shows fields. It does so until all is saved or the person cancels. */
  readonly isOpen: boolean;
  /** Whether something would be lost with "Cancel". */
  readonly hasChanges: boolean;
  readonly isSaving: boolean;
  /** Why it was not saved, when that is about no single field. */
  readonly problem: string | null;
  /** What already has the name that was asked for. */
  readonly taken: EditDraft<T>["taken"];
  readonly open: () => void;
  /** Does nothing while it is being saved, because that cannot be taken back. */
  readonly cancel: () => void;
  readonly save: () => void;
  /** `say` gives the words for a value that is no text. */
  readonly field: <K extends keyof T & string>(
    name: K,
    say?: (value: T[K]) => string,
  ) => EditField<T[K]>;
  readonly names: (name: NamesIn<T>) => EditNames;
}

export interface EditState {
  readonly isOpen: boolean;
  readonly open: () => void;
}

/** Those of these in which something was typed and not saved. */
export function useUnsaved(ids: readonly string[]): readonly string[] {
  const all = useSyncExternalStore(drafts.subscribe, drafts.getAll);
  return ids.filter((id) => {
    const draft = all.get(id);
    return draft !== undefined && hasTyped(draft);
  });
}

/** Whether something was typed in any of these and not saved. */
export function useHasTyped(ids: readonly string[]): boolean {
  return useSyncExternalStore(drafts.subscribe, () =>
    ids.some((id) => {
      const draft = drafts.get(id);
      return draft !== undefined && hasTyped(draft);
    }),
  );
}

/** To be called when what was edited is gone for good. */
export const dropEdit = drafts.drop;

/** Whether the fields of this are shown, for what happens outside of a rendering. */
export const isBeingEdited = (id: string): boolean => drafts.get(id) !== undefined;

/** Takes away what was typed. Does nothing while it is being saved. */
export function discardEdit(id: string): void {
  if (drafts.get(id)?.isSending !== true) drafts.drop(id);
}

/** Ends an edit in which nothing was typed, because nothing is lost with it. */
export function endUntouchedEdit(id: string): void {
  const draft = drafts.get(id);
  if (draft !== undefined && !hasTyped(draft)) discardEdit(id);
}

/** What is known of an edit without what is saved, for who has "Edit" and not the fields. */
export function useEditState(id: string): EditState {
  const store = draftsOf<Readonly<Record<string, unknown>>>();
  const draft = useSyncExternalStore(store.subscribe, () => store.get(id));
  return {
    isOpen: draft !== undefined,
    open: () => {
      if (store.get(id) === undefined) store.put(id, emptyDraft());
    },
  };
}

/**
 * Edits the fields of one thing (spec §3.1 and §11, AC-U176, AC-U177). What was typed is kept outside
 * of the page until it is saved or cancelled.
 */
export function useEdit<T extends object>(options: EditOptions<T>): Edit<T> {
  const { id, saved, revision, send, onSent, goneFrom } = options;
  const store = draftsOf<T>();
  const { isOpen, open } = useEditState(id);
  const stored = useSyncExternalStore(store.subscribe, () => store.get(id)) ?? emptyDraft<T>();
  const draft = settle(stored, saved, goneFrom?.(stored.typed));
  // `useEditState` knows only the store, and both have to say the same.
  useLayoutEffect(() => store.change(id, (before) => (before === stored ? draft : before)));
  const hasChanges = hasTyped(draft);

  const { make } = useChange<Partial<T>, Created>({
    send: async (fields) => {
      store.change(id, beginSending);
      try {
        return await send(fields, revision);
      } catch (failure) {
        const error = failure as Error;
        // No other change is made until the page was read again, so "Save" waits for that too.
        const isSending = isOutdated(error);
        store.change(id, (before) => ({ ...refuse(before, error, fields), isSending }));
        throw error;
      }
    },
    onSent: (result) => {
      store.move(id, result.id);
      onSent?.(result);
    },
    // Not before, or the view would show for a moment what was there before.
    onRead: ({ id: savedId }, sent) => {
      const before = store.get(savedId);
      // Something else is typed there, which was not sent.
      if (before?.isSending !== true) return;
      const left = endSending(before, sent);
      if (left === null) store.drop(savedId);
      else store.put(savedId, left);
    },
    onConflict: () => store.change(id, (before) => ({ ...before, isSending: false })),
  });
  const field: Edit<T>["field"] = (name, say = String) => {
    const news = newsOf(draft, saved, name);
    return {
      value: valueIn(draft, saved, name),
      onChange: (value) => store.change(id, (before) => changeField(before, saved, name, value)),
      problem: draft.refusals[name],
      now: news === undefined ? undefined : say(news) || "Empty",
    };
  };
  return {
    isOpen,
    hasChanges,
    isSaving: draft.isSending,
    // An answer that was lost, or somebody who saved the same, leaves nothing to tell.
    problem: hasChanges ? draft.problem : null,
    taken: draft.taken,
    open,
    cancel: () => discardEdit(id),
    save: () => {
      if (store.get(id)?.isSending === true) return;
      store.change(id, (before) => addNames(before, saved));
      const changed = changedFields(store.get(id) ?? emptyDraft<T>(), saved);
      if (Object.keys(changed).length > 0) make(changed);
      else store.drop(id);
    },
    field,
    names: (name) => {
      // Only a list of names can be asked for, which the type of `field` does not know.
      const list = field(name, (names) => (names as readonly string[]).join(", "));
      const { value, ...row } = list as unknown as EditField<readonly string[]>;
      return {
        ...row,
        values: value,
        text: draft.names[name] ?? "",
        onType: (text) => store.change(id, (before) => typeName(before, name, text)),
      };
    },
  };
}
