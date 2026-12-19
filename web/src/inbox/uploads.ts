import type {
  OpenedUploadView,
  OpenUploadRequest,
  SessionView,
  UploadedFileView,
} from "../../../src/api/contract.ts";
import { formatCount, formatSize } from "../../../src/format.ts";
import { isArchiveName, normalizeRelPath } from "../../../src/paths.ts";
import { explainSize } from "../../../src/uploads/explain-size.ts";
import { ApiError } from "../api.ts";
import { type QueuedFile, type UnitEnd, type UnitState, UnitUpload } from "./unit-upload.ts";
import { type ChosenFiles, splitIntoUnits, type Unit, type UploadFile } from "./units.ts";

// Everything that this page uploads (spec §11.3). It knows neither React nor the DOM, and gets the
// requests and the clock from outside.

const MAX_SENDING = 2;
/** So many units can be open at once, so that a slow commit does not hold up the next files. */
const MAX_ACTIVE = 4;
/** How long to wait before the next try, and then always as long as the last one says. */
const RETRY_MS = [2000, 5000, 15_000, 30_000, 60_000] as const;
/** After so long without an answer a commit is asked for again. It does not begin anew then. */
const COMMIT_LIMIT_MS = 120_000;
const MAX_BREAKS = 5;
const MAX_RESTARTS = 3;
/** After so many the reason is hardly the units. */
const MAX_FAILURES_IN_A_ROW = 5;
const MAX_LISTED = 20;
/** Progress comes far more often than anybody can see. */
const SHOW_EVERY_MS = 100;

export interface SendOptions {
  readonly signal: AbortSignal;
  /** Told how many bytes are on their way so far. */
  readonly onProgress: (bytes: number) => void;
}

export type UploadLimits = SessionView["uploadLimits"];

/**
 * What the server is asked for. Each one fails with an `ApiError`, whose code is `offline` when
 * there was no answer, or with the reason of a signal that was aborted.
 */
export interface UploadRequests {
  readonly limits: (signal: AbortSignal) => Promise<UploadLimits>;
  readonly open: (files: OpenUploadRequest["files"]) => Promise<OpenedUploadView>;
  readonly send: (id: string, file: UploadFile, options: SendOptions) => Promise<void>;
  readonly check: (id: string, path: string, signal: AbortSignal) => Promise<UploadedFileView>;
  readonly commit: (id: string, signal: AbortSignal) => Promise<void>;
  readonly drop: (id: string) => Promise<void>;
}

export interface Clock {
  readonly now: () => number;
  /** Returns what calls it off. */
  readonly wait: (ms: number, work: () => void) => () => void;
}

export type ReadChosen = (signal: AbortSignal) => Promise<ChosenFiles>;

/** Why nothing goes on until a person did something (AC-U115). */
export interface Hold {
  readonly kind: "login" | "disk" | "failing";
  readonly error: ApiError;
}

export interface SendingRow {
  readonly path: string;
  readonly sent: number;
  readonly size: number;
}

/** A unit that was not added, at least once. It keeps its place in the list (AC-U116). */
export interface UnitRow {
  readonly index: number;
  readonly name: string;
  readonly state: UnitState;
  readonly error: ApiError | null;
  readonly canSend: boolean;
}

export interface ChangedName {
  readonly from: string;
  readonly to: string;
}

/** What was dropped together. */
export interface DropView {
  readonly kind: "drop";
  readonly key: number;
  /** `waiting` is for another drop, and `held` for the person. */
  readonly phase: "waiting" | "running" | "held" | "cancelling" | "ended";
  readonly names: readonly string[];
  readonly units: Readonly<Record<UnitEnd, number>> & { readonly total: number };
  /** Without those that will not be added. */
  readonly files: { readonly arrived: number; readonly total: number };
  readonly bytes: { readonly sent: number; readonly total: number };
  readonly hold: Hold | null;
  /** Whether there was no answer, and the page tries again by itself. */
  readonly isRetrying: boolean;
  /** Whether something was sent, so that cancelling loses something. */
  readonly hasSent: boolean;
  readonly isCancelled: boolean;
  readonly sending: readonly SendingRow[];
  readonly notAdded: readonly UnitRow[];
  /** How many more were not added than are listed. */
  readonly moreNotAdded: number;
  readonly canSendAll: boolean;
  /** Names that were in `downloads/` already. Nobody compared what has them. */
  readonly there: readonly string[];
  /** Whether one of those is a folder, in which something new can be missing. */
  readonly isFolderThere: boolean;
  readonly renamed: readonly ChangedName[];
  /** Whether something was in a folder that only organized, and goes to `downloads/` without it. */
  readonly leavesFolders: boolean;
  readonly emptyFolders: number;
}

export type UploadView =
  | { readonly kind: "reading"; readonly key: number }
  | { readonly kind: "empty"; readonly key: number }
  | DropView;

/** The uploads of this page. They live longer than the Inbox (AC-U83). */
export interface Uploads {
  readonly get: () => readonly UploadView[];
  /** Returns what ends it. */
  readonly subscribe: (listener: () => void) => () => void;
  readonly add: (read: ReadChosen) => void;
  /** Goes on after a person did what was needed. */
  readonly goOn: () => void;
  /** Tries one unit again, or all that were not added. */
  readonly sendAgain: (key: number, index?: number) => void;
  /** Drops what is not added yet. */
  readonly cancel: (key: number) => void;
  /** Takes away one that ended, or that is still being read. */
  readonly forget: (key: number) => void;
  /** Ends when the server was told. None is shown from the start. */
  readonly cancelAll: () => Promise<void>;
  /** Whether something is lost when the page goes. */
  readonly hasUnfinished: () => boolean;
}

export function createUploads(requests: UploadRequests, clock: Clock): Uploads {
  return new UploadLine(requests, clock);
}

/** What was dropped together, with what is remembered of its units for the person. */
class Drop {
  readonly key: number;
  readonly units: readonly UnitUpload[];
  readonly names: readonly string[];
  readonly leavesFolders: boolean;
  readonly emptyFolders: number;
  /** Units that were not added, in that order. They stay in it when they are sent again. */
  listed: readonly UnitUpload[] = [];
  renamed: readonly ChangedName[] = [];
  hasSent = false;
  isCancelled = false;

  constructor(key: number, units: readonly Unit[], emptyFolders: number) {
    this.key = key;
    this.units = units.map((unit) => new UnitUpload(unit));
    this.names = units.map(({ name }) => name);
    this.leavesFolders = units.some(({ name, path }) => name !== path);
    this.emptyFolders = emptyFolders;
  }

  get isFinished(): boolean {
    return this.units.every((unit) => unit.isFinished);
  }

  noteRenamed(changes: readonly ChangedName[]): void {
    const isNew = ({ from }: ChangedName): boolean =>
      !this.renamed.some((change) => change.from === from);
    const added = changes.filter(isNew);
    if (added.length > 0) this.renamed = [...this.renamed, ...added];
  }
}

type Entry =
  | { readonly kind: "reading" | "empty"; readonly key: number; readonly reading: AbortController }
  | { readonly kind: "drop"; readonly key: number; readonly drop: Drop };

class UploadLine implements Uploads {
  readonly #requests: UploadRequests;
  readonly #clock: Clock;
  readonly #listeners = new Set<() => void>();
  #entries: readonly Entry[] = [];
  /** Units that the server knows or is asked to open, and the drop of each. */
  readonly #active = new Map<UnitUpload, Drop>();
  #hold: Hold | null = null;
  /** How often there was no answer since the last one. */
  #tries = 0;
  #stopRetry: (() => void) | null = null;
  #failuresInARow = 0;
  #shown: readonly UploadView[] = [];
  #shownAt = Number.NEGATIVE_INFINITY;
  #stopShow: (() => void) | null = null;
  #keys = 0;

  constructor(requests: UploadRequests, clock: Clock) {
    this.#requests = requests;
    this.#clock = clock;
  }

  readonly get = (): readonly UploadView[] => this.#shown;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  };

  readonly add = (read: ReadChosen): void => {
    this.#keys += 1;
    const entry: Entry = { kind: "reading", key: this.#keys, reading: new AbortController() };
    this.#entries = [...this.#entries, entry];
    this.#show();
    void this.#read(entry.key, read, entry.reading);
  };

  readonly goOn = (): void => {
    this.#hold = null;
    this.#failuresInARow = 0;
    this.#stopRetrying();
    this.#goOn();
    this.#show();
  };

  readonly sendAgain = (key: number, index?: number): void => {
    const drop = this.#find(key);
    if (drop === null || drop.isCancelled) return;
    const units = index === undefined ? drop.units : drop.units.slice(index, index + 1);
    if (index === undefined) drop.listed = [];
    for (const unit of units) if (canSend(unit)) unit.wait();
    this.#goOn();
    this.#show();
  };

  readonly cancel = (key: number): void => {
    const drop = this.#find(key);
    if (drop === null) {
      this.forget(key);
      return;
    }
    drop.isCancelled = true;
    for (const unit of drop.units) {
      if (unit.state === "adding") {
        unit.isLeaving = true;
        if (!unit.isCommitRunning) void this.#leave(unit, drop);
      } else if (!unit.isFinished) this.#end(unit, drop, "cancelled");
    }
    this.#goOn();
    this.#show();
  };

  readonly forget = (key: number): void => {
    for (const entry of this.#entries) {
      if (entry.key === key && entry.kind !== "drop") entry.reading.abort();
    }
    this.#entries = this.#entries.filter((entry) => entry.key !== key);
    this.#show();
  };

  readonly cancelAll = async (): Promise<void> => {
    const entries = this.#entries;
    const active = [...this.#active.keys()];
    this.#entries = [];
    this.#active.clear();
    this.#hold = null;
    this.#stopRetrying();
    this.#show();
    for (const entry of entries) if (entry.kind !== "drop") entry.reading.abort();
    // The requests have to leave at once, because the page may be closing.
    await Promise.all(
      active.map(async (unit) => {
        const { id, opening, isCommitRunning } = unit;
        unit.end("cancelled", null);
        if (id !== null && !isCommitRunning) await this.#dropThere(id);
        // It is dropped as soon as the server told its id.
        await opening;
      }),
    );
  };

  readonly hasUnfinished = (): boolean =>
    this.#entries.some((entry) =>
      entry.kind === "drop" ? !entry.drop.isFinished : entry.kind === "reading",
    );

  #find(key: number): Drop | null {
    const entry = this.#entries.find((one) => one.key === key);
    return entry?.kind === "drop" ? entry.drop : null;
  }

  async #read(key: number, read: ReadChosen, reading: AbortController): Promise<void> {
    const { signal } = reading;
    const [limits, chosen] = await Promise.all([this.#readLimits(signal), read(signal)]);
    const units = await splitIntoUnits(chosen);
    if (signal.aborted) return;
    const isEmpty = units.length === 0;
    const drop = new Drop(key, units, chosen.emptyFolders.length);
    for (const unit of drop.units) {
      const error = explainRefusal(unit.unit) ?? explainLimits(unit.unit, limits);
      if (error !== null) this.#end(unit, drop, "refused", error);
    }
    const entry: Entry = isEmpty ? { kind: "empty", key, reading } : { kind: "drop", key, drop };
    this.#entries = this.#entries.map((one) => (one.key === key ? entry : one));
    this.#goOn();
    this.#show();
  }

  /** Null without an answer. Then the server tells what is too large when its turn comes. */
  async #readLimits(signal: AbortSignal): Promise<UploadLimits | null> {
    try {
      return await this.#requests.limits(signal);
    } catch (error) {
      if (error instanceof ApiError || signal.aborted) return null;
      throw error;
    }
  }

  /**
   * Starts everything that can be started now. What has to be done next is only read from the state
   * of the units, so it does not matter what was interrupted, and where. It is shown afterwards,
   * because what was started may tell nothing more for a long time.
   */
  #goOn(): void {
    if (!this.hasUnfinished()) this.#hold = null;
    if (this.#hold === null && this.#stopRetry === null) this.#startNext();
    this.#showSoon();
  }

  #startNext(): void {
    for (const [unit, drop] of this.#active) {
      if (unit.state === "opening" && unit.opening === null) this.#open(unit, drop);
      if (unit.state === "adding" && !unit.isCommitRunning) void this.#commit(unit, drop);
    }
    let free = MAX_SENDING;
    for (const unit of this.#active.keys()) {
      // One that is being opened will send a file at once.
      free -= unit.state === "opening" ? 1 : unit.sending.size;
    }
    for (const [unit, drop] of this.#active) {
      while (free > 0) {
        const started = unit.startFile();
        if (started === null) break;
        free -= 1;
        void this.#send(unit, drop, ...started);
      }
    }
    for (const [unit, drop] of this.#listWaiting()) {
      if (free <= 0 || this.#active.size >= MAX_ACTIVE) break;
      free -= 1;
      unit.state = "opening";
      this.#active.set(unit, drop);
      this.#open(unit, drop);
    }
  }

  *#listWaiting(): Generator<readonly [UnitUpload, Drop]> {
    for (const entry of this.#entries) {
      if (entry.kind !== "drop") continue;
      for (const unit of entry.drop.units) if (unit.state === "waiting") yield [unit, entry.drop];
    }
  }

  #open(unit: UnitUpload, drop: Drop): void {
    const open = async (): Promise<void> => {
      try {
        const opened = await this.#ask(() => this.#requests.open(announce(unit.unit)));
        if (unit.state !== "opening") {
          await this.#dropThere(opened.id);
          return;
        }
        unit.opened(opened);
        drop.noteRenamed(listChanges(opened.renamed));
      } catch (error) {
        if (unit.state !== "opening") return;
        this.#takeFailure(unit, drop, error);
      }
    };
    unit.opening = open().finally(() => {
      unit.opening = null;
      this.#goOn();
    });
  }

  async #send(unit: UnitUpload, drop: Drop, file: QueuedFile, signal: AbortSignal): Promise<void> {
    const onProgress = (bytes: number): void => {
      if (signal.aborted) return;
      // What is sent around the file is counted too.
      file.sent = Math.min(bytes, file.data.size);
      drop.hasSent = true;
      this.#showSoon();
    };
    const id = unit.id ?? "";
    try {
      if (!(file.isUnsure && (await this.#isThere(id, file, signal)))) {
        await this.#ask(() => this.#requests.send(id, file, { signal, onProgress }));
      }
      if (signal.aborted) return;
      file.isUnsure = false;
      drop.hasSent = true;
      unit.fileArrived(file);
    } catch (error) {
      if (signal.aborted) return;
      file.isUnsure = isNoAnswer(error);
      unit.putBack(file);
      this.#takeFailure(unit, drop, error);
    }
    this.#goOn();
  }

  /** Asks what became of a file whose answer did not come (AC-U123). */
  async #isThere(id: string, file: QueuedFile, signal: AbortSignal): Promise<boolean> {
    const { state } = await this.#ask(() => this.#requests.check(id, file.path, signal));
    if (state === "here") return true;
    file.breaks += 1;
    if (file.breaks >= MAX_BREAKS) {
      throw new ApiError(
        0,
        "broken",
        `The connection broke off ${MAX_BREAKS} times while "${file.path}" was sent, although Satchel answers. Something in between may not let it through, for example a proxy with a limit for the size.`,
      );
    }
    return false;
  }

  async #commit(unit: UnitUpload, drop: Drop): Promise<void> {
    const limit = new AbortController();
    const stopLimit = this.#clock.wait(COMMIT_LIMIT_MS, () => limit.abort());
    const id = unit.id ?? "";
    unit.isCommitRunning = true;
    try {
      await this.#ask(() => this.#requests.commit(id, limit.signal));
      this.#end(unit, drop, "added");
    } catch (error) {
      const isLate = limit.signal.aborted;
      if (isLate || isNoAnswer(error)) unit.isCommitUnsure = true;
      if (unit.isLeaving) await this.#leave(unit, drop);
      // One that only takes long is asked for again at once.
      else if (!isLate) this.#takeFailure(unit, drop, error);
    } finally {
      stopLimit();
      unit.isCommitRunning = false;
    }
    this.#goOn();
  }

  /** Ends a unit that was cancelled after its commit was asked for. */
  async #leave(unit: UnitUpload, drop: Drop): Promise<void> {
    if (!unit.isCommitUnsure || unit.id === null) {
      this.#end(unit, drop, "cancelled");
      return;
    }
    const { id } = unit;
    // So that nothing asks for the commit meanwhile.
    unit.isCommitRunning = true;
    // What can be dropped was not added.
    if (await this.#dropThere(id)) unit.id = null;
    this.#end(unit, drop, unit.id === null ? "cancelled" : "unsure");
    unit.isCommitRunning = false;
    this.#goOn();
  }

  /** Notes whether Satchel answers, which a refusal does too. */
  async #ask<T>(work: () => Promise<T>): Promise<T> {
    try {
      const answer = await work();
      this.#tries = 0;
      return answer;
    } catch (error) {
      if (error instanceof ApiError && error.status > 0) this.#tries = 0;
      throw error;
    }
  }

  #takeFailure(unit: UnitUpload, drop: Drop, error: unknown): void {
    if (!(error instanceof ApiError)) throw error;
    switch (error.code) {
      case "offline":
        this.#retryLater();
        return;
      case "login_required":
        this.#hold = { kind: "login", error };
        return;
      case "disk_full":
        this.#hold = { kind: "disk", error };
        return;
      case "not_found":
        this.#beginAnew(unit, drop, error);
        return;
      case "names_refused":
        this.#end(unit, drop, isThereAlready(unit, error) ? "there" : "refused", error);
        return;
      default:
        this.#end(unit, drop, isRefusal(unit, error) ? "refused" : "failed", error);
    }
  }

  /** The server does not have it any more, for example after it was started again (AC-U87). */
  #beginAnew(unit: UnitUpload, drop: Drop, error: ApiError): void {
    if (unit.isCommitUnsure) this.#end(unit, drop, "unsure");
    else if (unit.restarts >= MAX_RESTARTS) this.#end(unit, drop, "failed", error);
    else unit.beginAnew();
  }

  #retryLater(): void {
    if (this.#stopRetry !== null) return;
    const ms = RETRY_MS[Math.min(this.#tries, RETRY_MS.length - 1)] ?? 0;
    this.#tries += 1;
    this.#stopRetry = this.#clock.wait(ms, () => {
      this.#stopRetry = null;
      this.#goOn();
    });
  }

  #stopRetrying(): void {
    this.#stopRetry?.();
    this.#stopRetry = null;
    this.#tries = 0;
  }

  #end(unit: UnitUpload, drop: Drop, state: UnitEnd, error: ApiError | null = null): void {
    const { id } = unit;
    unit.end(state, error);
    this.#active.delete(unit);
    if (id !== null && state !== "added" && state !== "unsure") void this.#dropThere(id);
    if (state === "added") {
      drop.hasSent = true;
      this.#failuresInARow = 0;
    }
    if (isNotAdded(unit) && !drop.listed.includes(unit)) drop.listed = [...drop.listed, unit];
    if (state !== "failed" || error === null) return;
    this.#failuresInARow += 1;
    if (this.#failuresInARow >= MAX_FAILURES_IN_A_ROW) this.#hold ??= { kind: "failing", error };
  }

  /** Tells whether the server had it. It drops by itself what it hears nothing of for an hour. */
  async #dropThere(id: string): Promise<boolean> {
    try {
      await this.#requests.drop(id);
      return true;
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      return false;
    }
  }

  #showSoon(): void {
    const ms = this.#shownAt + SHOW_EVERY_MS - this.#clock.now();
    if (ms <= 0) this.#show();
    else this.#stopShow ??= this.#clock.wait(ms, () => this.#show());
  }

  #show(): void {
    this.#stopShow?.();
    this.#stopShow = null;
    this.#shownAt = this.#clock.now();
    let isFirst = true;
    this.#shown = this.#entries.map((entry) => {
      if (entry.kind !== "drop") return { kind: entry.kind, key: entry.key };
      const view = this.#look(entry.drop, isFirst);
      if (view.phase !== "ended") isFirst = false;
      return view;
    });
    for (const listener of this.#listeners) listener();
  }

  /** `isFirst` says whether it is the first one that is not finished, which tells the problems. */
  #look(drop: Drop, isFirst: boolean): DropView {
    const units = { added: 0, there: 0, refused: 0, failed: 0, unsure: 0, cancelled: 0 };
    const files = { arrived: 0, total: 0 };
    const bytes = { sent: 0, total: 0 };
    const sending: SendingRow[] = [];
    const there: string[] = [];
    let isActive = false;
    for (const unit of drop.units) {
      const { state } = unit;
      if (isEnd(state)) units[state] += 1;
      else if (state !== "waiting") isActive = true;
      // The answers come in any order, and this is the one of the drop.
      if (state === "there") there.push(unit.name);
      if (unit.isFinished && state !== "added") continue;
      files.arrived += unit.arrived.files;
      files.total += unit.unit.files.length;
      bytes.sent += unit.bytesSent;
      bytes.total += unit.size;
      for (const { path, sent, data } of unit.sending.keys()) {
        sending.push({ path, sent, size: data.size });
      }
    }
    const listed = drop.listed.slice(0, MAX_LISTED);
    const isEnded = drop.isFinished;
    const hold = isFirst && !isEnded && !drop.isCancelled ? this.#hold : null;
    return {
      kind: "drop",
      key: drop.key,
      phase: isEnded
        ? "ended"
        : drop.isCancelled
          ? "cancelling"
          : hold !== null
            ? "held"
            : isFirst || isActive
              ? "running"
              : "waiting",
      names: drop.names,
      units: { ...units, total: drop.units.length },
      files,
      bytes,
      hold,
      isRetrying: isActive && this.#tries > 0,
      hasSent: drop.hasSent,
      isCancelled: drop.isCancelled,
      sending,
      notAdded: listed.map((unit) => ({
        index: drop.units.indexOf(unit),
        name: unit.name,
        state: unit.state,
        error: unit.error,
        canSend: !drop.isCancelled && canSend(unit),
      })),
      moreNotAdded: drop.listed.slice(MAX_LISTED).filter(isNotAdded).length,
      canSendAll: !drop.isCancelled && drop.listed.filter(canSend).length > 1,
      there,
      isFolderThere: drop.units.some(({ state, unit }) => state === "there" && isFolder(unit)),
      renamed: drop.renamed,
      leavesFolders: drop.leavesFolders,
      emptyFolders: drop.emptyFolders,
    };
  }
}

function isEnd(state: UnitState): state is UnitEnd {
  return !["waiting", "opening", "sending", "adding"].includes(state);
}

function isNotAdded({ state }: UnitUpload): boolean {
  return state === "refused" || state === "failed" || state === "unsure";
}

/** Nobody can tell whether an unsure one is there, and what the page refuses is never sent. */
function canSend({ state, unit }: UnitUpload): boolean {
  return (state === "refused" || state === "failed") && explainRefusal(unit) === null;
}

function isNoAnswer(error: unknown): boolean {
  return error instanceof ApiError && error.code === "offline";
}

/** Whether it would be refused each time, so that it says nothing about the others. */
function isRefusal({ id }: UnitUpload, { code }: ApiError): boolean {
  return code === "too_large" || (code === "bad_request" && id === null);
}

/** Whether all names of it are taken. */
function isThereAlready({ unit }: UnitUpload, { names }: ApiError): boolean {
  if (names === undefined || names.more > 0) return false;
  const tops = new Set(unit.files.map(({ path }) => path.split("/", 1)[0]));
  const isTaken = names.items.every(({ problem }) => problem === "exists");
  return isTaken && names.items.length === tops.size;
}

/** Why the page does not even ask Satchel to take a unit, or null. */
function explainRefusal({ path, unreadable, sameNameAs }: Unit): ApiError | null {
  if (sameNameAs !== null) {
    return new ApiError(
      0,
      "same_name",
      `"${path}" would get the same name in downloads as "${sameNameAs}". Rename one of them, and drop it again.`,
    );
  }
  const [first, ...others] = unreadable;
  if (first === undefined) return null;
  const more = others.length === 0 ? "" : ` and ${others.length} more`;
  return new ApiError(
    0,
    "unreadable",
    `The browser cannot read "${first}"${more}. Check who may read it, and drop it again.`,
  );
}

/**
 * Why the server would refuse a unit for its size, or null. It is told at once, because the turn of
 * a unit can come hours later (AC-U90). The limits can be raised, so it can be sent again.
 */
function explainLimits(unit: Unit, limits: UploadLimits | null): ApiError | null {
  if (limits === null) return null;
  const files = announce(unit);
  const problem = explainSize(files, limits.bytes) ?? explainFileCount(files, limits);
  if (problem === null) return null;
  const hasArchives = isFolder(unit) && files.some(({ path }) => isArchiveName(path));
  const hint = hasArchives ? " The archives in it can be dropped on their own." : "";
  return new ApiError(0, "too_large", `${problem}${hint}`);
}

function explainFileCount(
  files: OpenUploadRequest["files"],
  { files: most, listBytes }: UploadLimits,
): string | null {
  const has = `This has ${formatCount(files.length, "file")}`;
  const remedy = "Pack it as an archive, and upload that.";
  if (files.length > most) {
    return `${has}, and a folder may have at most ${formatCount(most, "file")}. ${remedy}`;
  }
  // As `open` sends it.
  if (new TextEncoder().encode(JSON.stringify({ files })).length <= listBytes) return null;
  return `${has}, and the list of their names has more than ${formatSize(listBytes)}. ${remedy}`;
}

function announce({ files }: Unit): OpenUploadRequest["files"] {
  return files.map(({ path, data }) => ({ path, size: data.size }));
}

function isFolder({ files }: Unit): boolean {
  return files.some(({ path }) => path.includes("/"));
}

/** Each name that got another one, once, however many files are in that folder (AC-U81). */
function listChanges(renamed: OpenedUploadView["renamed"]): readonly ChangedName[] {
  const changes = new Map<string, string>();
  for (const { path, storedAs } of renamed) {
    const before = normalizeRelPath(path).split("/");
    for (const [depth, name] of storedAs.split("/").entries()) {
      if (before[depth] !== name) changes.set(before.slice(0, depth + 1).join("/"), name);
    }
  }
  return [...changes].map(([from, to]) => ({ from, to }));
}
