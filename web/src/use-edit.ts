import { useSyncExternalStore } from "react";

import { createDrafts } from "./drafts.ts";
import {
  beginSending,
  changedFields,
  changeField,
  type EditDraft,
  emptyDraft,
  endSending,
  newsOf,
  refuse,
  valueIn,
} from "./edit-draft.ts";
import { useChange } from "./licenses/use-change.ts";

/** By the id of what is edited. No two things have the same id, so one store is enough. */
const drafts = createDrafts<EditDraft<never>>();

/** The fields of a draft belong to its id, which the type of the store cannot say. */
const draftsOf = <T>() => drafts as unknown as ReturnType<typeof createDrafts<EditDraft<T>>>;

export interface EditOptions<T, R> {
  readonly id: string;
  /** What is saved, as the form shows it, with an empty text for none. */
  readonly saved: T;
  /** The `editRevision` of it. */
  readonly revision: string;
  /** Sends the changed fields and nothing else. */
  readonly send: (changed: Partial<T>, revision: string) => Promise<R>;
  /** Comes before the page reads the new state, for an answer with another id. */
  readonly onSent?: (result: R) => void;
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
}

export interface EditState {
  readonly isOpen: boolean;
  /** Whether something was typed and not saved. */
  readonly hasTyped: boolean;
  readonly open: () => void;
  /** Takes away what was typed. Does nothing while it is being saved. */
  readonly discard: () => void;
}

/** What is known of an edit without what is saved, for who has "Edit" and not the fields. */
export function useEditState(id: string): EditState {
  const store = draftsOf<Readonly<Record<string, unknown>>>();
  const draft = useSyncExternalStore(store.subscribe, () => store.get(id));
  return {
    isOpen: draft !== undefined,
    hasTyped: draft !== undefined && Object.keys(changedFields(draft, draft.before)).length > 0,
    open: () => {
      if (store.get(id) === undefined) store.put(id, emptyDraft());
    },
    discard: () => {
      if (store.get(id)?.isSending !== true) store.drop(id);
    },
  };
}

/**
 * Edits the fields of one thing (spec §3.1 and §11, AC-U176, AC-U177). What was typed is kept outside
 * of the page until it is saved or cancelled.
 */
export function useEdit<T extends object, R = unknown>(options: EditOptions<T, R>): Edit<T> {
  const { id, saved, revision, send, onSent } = options;
  const store = draftsOf<T>();
  const { isOpen, open, discard } = useEditState(id);
  const draft = useSyncExternalStore(store.subscribe, () => store.get(id)) ?? emptyDraft<T>();
  const changed = changedFields(draft, saved);
  const hasChanges = Object.keys(changed).length > 0;

  const { make } = useChange<Partial<T>, R>({
    send: async (fields) => {
      store.change(id, beginSending);
      try {
        return await send(fields, revision);
      } catch (error) {
        store.change(id, (before) => refuse(before, error as Error));
        throw error;
      }
    },
    ...(onSent === undefined ? {} : { onSent }),
    // Not before, or the view would show for a moment what was there before.
    onRead: (_, sent) => {
      const before = store.get(id);
      if (before === undefined) return;
      const left = endSending(before, sent);
      if (left === null) store.drop(id);
      else store.put(id, left);
    },
  });
  return {
    isOpen,
    hasChanges,
    isSaving: draft.isSending,
    // An answer that was lost, or somebody who saved the same, leaves nothing to tell.
    problem: hasChanges ? draft.problem : null,
    taken: draft.taken,
    open,
    cancel: discard,
    save: () => {
      if (store.get(id)?.isSending === true) return;
      if (hasChanges) make(changed);
      else store.drop(id);
    },
    field: (name, say = String) => {
      const news = newsOf(draft, saved, name);
      return {
        value: valueIn(draft, saved, name),
        onChange: (value) => store.change(id, (before) => changeField(before, saved, name, value)),
        problem: draft.refusals[name],
        now: news === undefined ? undefined : say(news) || "Empty",
      };
    },
  };
}
