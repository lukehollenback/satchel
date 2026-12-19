/**
 * What a person typed and chose, by the id of what it is about. It is kept outside of the pages, so
 * a look at another page loses nothing. A logout loads Satchel anew in every tab, and so clears it
 * (AC-U43).
 */
export interface Drafts<T> {
  /** For `useSyncExternalStore`, as `get` and `getAll` are. */
  readonly subscribe: (listener: () => void) => () => void;
  readonly get: (id: string) => T | undefined;
  /** In the order in which they were begun. Another map after every change. */
  readonly getAll: () => ReadonlyMap<string, T>;
  readonly put: (id: string, draft: T) => void;
  /** Does nothing when there is no draft. The page of it may be gone by now. */
  readonly change: (id: string, change: (draft: T) => T) => void;
  readonly drop: (id: string) => void;
}

export function createDrafts<T>(): Drafts<T> {
  let drafts: ReadonlyMap<string, T> = new Map();
  const listeners = new Set<() => void>();
  const replace = (next: ReadonlyMap<string, T>): void => {
    drafts = next;
    for (const listener of listeners) listener();
  };
  const put = (id: string, draft: T): void => {
    if (drafts.get(id) !== draft) replace(new Map(drafts).set(id, draft));
  };
  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    get: (id) => drafts.get(id),
    getAll: () => drafts,
    put,
    change: (id, change) => {
      const draft = drafts.get(id);
      if (draft !== undefined) put(id, change(draft));
    },
    drop: (id) => {
      if (drafts.has(id)) replace(new Map([...drafts].filter(([other]) => other !== id)));
    },
  };
}
