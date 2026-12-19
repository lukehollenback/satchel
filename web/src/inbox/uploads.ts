import {
  createUploadQueue,
  type UploadFile,
  type UploadQueue,
  type UploadRequests,
  type UploadState,
} from "./upload-queue.ts";

/** Progress comes far more often than anybody can see. */
const PROGRESS_EVERY_MS = 100;

/** What a person dropped or chose together. */
export interface ChosenFiles {
  readonly files: readonly UploadFile[];
  readonly emptyFolders: readonly string[];
  /** Folders and files that the browser could not read. */
  readonly unreadable: readonly string[];
}

export type ReadChosen = (signal: AbortSignal) => Promise<ChosenFiles>;

export type UploadView = { readonly key: number } & (
  | { readonly kind: "reading" }
  /** Nothing is uploaded, because a part of a folder would become a pack (AC-U86). */
  | { readonly kind: "unreadable"; readonly folders: readonly string[] }
  | { readonly kind: "empty" }
  | {
      readonly kind: "upload";
      readonly state: UploadState;
      readonly emptyFolders: number;
      /** Whether it goes on by itself once the one before it ended. */
      readonly isInLine: boolean;
    }
);

/** The uploads of this page, one after the other. They live longer than the Inbox (AC-U83). */
export interface Uploads {
  readonly get: () => readonly UploadView[];
  /** Returns what ends it. */
  readonly subscribe: (listener: () => void) => () => void;
  readonly add: (read: ReadChosen) => void;
  /** Sends one file that failed, or everything that is missing. */
  readonly goOn: (key: number, index?: number) => void;
  readonly cancel: (key: number) => void;
  /** Takes away one that ended, once the person knows. */
  readonly forget: (key: number) => void;
  /** Ends when the server was told. None is shown from the start. */
  readonly cancelAll: () => Promise<void>;
  /** Whether something is lost when the page goes. */
  readonly hasUnfinished: () => boolean;
}

export function createUploads(requests: UploadRequests): Uploads {
  return new UploadLine(requests);
}

interface Entry {
  readonly key: number;
  readonly reading: AbortController;
  queue: UploadQueue | null;
  isInLine: boolean;
  view: UploadView;
}

class UploadLine implements Uploads {
  readonly #requests: UploadRequests;
  readonly #listeners = new Set<() => void>();
  #entries: readonly Entry[] = [];
  #line: readonly Entry[] = [];
  #shown: readonly UploadView[] = [];
  #timer: ReturnType<typeof setTimeout> | undefined;
  #keys = 0;

  constructor(requests: UploadRequests) {
    this.#requests = requests;
  }

  readonly get = (): readonly UploadView[] => this.#shown;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  };

  readonly add = (read: ReadChosen): void => {
    this.#keys += 1;
    const key = this.#keys;
    const entry: Entry = {
      key,
      reading: new AbortController(),
      queue: null,
      isInLine: false,
      view: { key, kind: "reading" },
    };
    this.#entries = [...this.#entries.filter(({ view }) => !isRefused(view)), entry];
    this.#show();
    void this.#read(entry, read);
  };

  readonly goOn = (key: number, index?: number): void => {
    const entry = this.#find(key);
    if (!entry?.queue) return;
    entry.queue.retry(index);
    if (isActive(entry.view)) entry.queue.start();
    // The others wait for one that is in the way, so it cannot wait for them.
    else if (isInTheWay(entry.view)) this.#lineUp(entry, [entry, ...this.#line]);
    else this.#lineUp(entry, [...this.#line, entry]);
  };

  readonly cancel = (key: number): void => {
    const entry = this.#find(key);
    if (entry === undefined) return;
    entry.reading.abort();
    if (entry.queue === null) {
      this.forget(key);
      return;
    }
    this.#leaveLine(entry);
    void entry.queue.cancel();
  };

  readonly forget = (key: number): void => {
    this.#entries = this.#entries.filter((entry) => entry.key !== key);
    this.#line = this.#line.filter((entry) => entry.key !== key);
    this.#show();
    this.#startNext();
  };

  readonly cancelAll = async (): Promise<void> => {
    const entries = this.#entries;
    this.#entries = [];
    this.#line = [];
    this.#show();
    for (const { reading } of entries) reading.abort();
    await Promise.all(entries.map(({ queue }) => queue?.cancel()));
  };

  readonly hasUnfinished = (): boolean => this.#entries.some(({ view }) => isUnfinished(view));

  async #read(entry: Entry, read: ReadChosen): Promise<void> {
    const { key, reading } = entry;
    const { files, emptyFolders, unreadable } = await read(reading.signal);
    if (reading.signal.aborted) return;
    if (unreadable.length > 0 || files.length === 0) {
      entry.view =
        unreadable.length > 0
          ? { key, kind: "unreadable", folders: unreadable }
          : { key, kind: "empty" };
      this.#show();
      return;
    }
    const look = (state: UploadState): UploadView => ({
      key,
      kind: "upload",
      state,
      emptyFolders: emptyFolders.length,
      isInLine: entry.isInLine,
    });
    entry.queue = createUploadQueue(files, this.#requests, (state) => {
      const before = entry.view;
      entry.view = look(state);
      if (isOnlyProgress(before, entry.view)) this.#showSoon();
      else this.#show();
      this.#startNext();
    });
    entry.view = look(entry.queue.state());
    this.#lineUp(entry, [...this.#line, entry]);
  }

  #find(key: number): Entry | undefined {
    return this.#entries.find((entry) => entry.key === key);
  }

  #lineUp(entry: Entry, line: readonly Entry[]): void {
    // It can be in the line already, and keeps its first place in it.
    this.#line = [...new Set(line)];
    this.#setInLine(entry, true);
    this.#startNext();
    this.#show();
  }

  #leaveLine(entry: Entry): void {
    this.#line = this.#line.filter((other) => other !== entry);
    this.#setInLine(entry, false);
  }

  #setInLine(entry: Entry, isInLine: boolean): void {
    entry.isInLine = isInLine;
    if (entry.view.kind === "upload") entry.view = { ...entry.view, isInLine };
  }

  /** One at a time, so that no more than two files of this page are ever sent at once. */
  #startNext(): void {
    const [next] = this.#line;
    if (next === undefined) return;
    if (this.#entries.some((entry) => entry !== next && isInTheWay(entry.view))) return;
    this.#leaveLine(next);
    next.queue?.start();
  }

  #showSoon(): void {
    this.#timer ??= setTimeout(() => this.#show(), PROGRESS_EVERY_MS);
  }

  #show(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#shown = this.#entries.map(({ view }) => view);
    for (const listener of this.#listeners) listener();
  }
}

function isActive(view: UploadView): boolean {
  return view.kind === "upload" && ["opening", "sending", "adding"].includes(view.state.phase);
}

/** The next one would meet the same login or the same silence (AC-U89). */
function isInTheWay(view: UploadView): boolean {
  return isActive(view) || (view.kind === "upload" && view.state.problem?.kind === "held");
}

/** Whether nothing came of it, so there is nothing to lose. */
function isRefused(view: UploadView): boolean {
  if (view.kind !== "upload") return view.kind !== "reading";
  return view.state.problem?.kind === "refused";
}

function isUnfinished(view: UploadView): boolean {
  if (isRefused(view)) return false;
  return view.kind !== "upload" || !["added", "cancelled"].includes(view.state.phase);
}

function isOnlyProgress(before: UploadView, after: UploadView): boolean {
  if (before.kind !== "upload" || after.kind !== "upload") return false;
  const [a, b] = [before.state, after.state];
  return a.phase === b.phase && a.problem === b.problem && a.files.failed === b.files.failed;
}
