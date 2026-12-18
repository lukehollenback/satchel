import { relative, sep } from "node:path";

import { type ChokidarOptions, type FSWatcher, watch } from "chokidar";

import { isIgnoredName } from "./import/discover.ts";

/**
 * File system events are not reliable on network drives and in some container setups, so a full
 * rescan also runs on this interval (spec §2).
 */
export const DEFAULT_RESCAN_MS = 10 * 60 * 1000;
/** How long a failed scan waits before it is tried again, unless a change comes first. */
export const DEFAULT_RETRY_MS = 60 * 1000;
/** The longest that steady changes may hold back a scan. */
export const DEFAULT_MAX_WAIT_MS = 10 * 1000;
/** The longest pause that a long scan makes the next change wait for. */
const MAX_PAUSE_MS = 60 * 1000;

/** What a scan is told when it starts. */
export interface ScanRequest {
  /** Aborted when the watcher stops. A scan that stops for it is not an error. */
  readonly signal: AbortSignal;
  /**
   * False for a scan that only a change caused, which may leave out the slow checks that the
   * startup scan and the periodic ones make (spec §2).
   */
  readonly isFull: boolean;
}

/** The part of chokidar's watcher that is used, so a test can send what the system would not. */
export type FolderWatcher = Pick<FSWatcher, "on" | "once" | "close">;
export type WatchFolder = (path: string, options: ChokidarOptions) => FolderWatcher;

export interface DownloadsWatcherOptions {
  readonly downloadsDir: string;
  /** Runs a scan. Scans never overlap. A scan that throws is reported to `onError`. */
  readonly onChange: (scan: ScanRequest) => Promise<void>;
  /** Told about every failed scan. Never silent. */
  readonly onError: (error: unknown) => void;
  /**
   * Told about an error of the system's watcher, once for each path and reason. It never ends the
   * watcher: what is not watched is found by the periodic rescan (spec §5.1).
   */
  readonly onWatchError: (error: NodeJS.ErrnoException) => void;
  /** How long a scan waits for more changes to arrive, so a copy of many files is one scan. */
  readonly debounceMs: number;
  /** The longest that steady changes may hold a scan back. */
  readonly maxWaitMs?: number;
  /** Scans again after this long without any other scan. */
  readonly rescanMs?: number;
  /** Scans again after this long when the last scan failed. */
  readonly retryMs?: number;
  readonly watchFolder?: WatchFolder;
  /**
   * The clock that plans are made with, in milliseconds. It must never go back, so that setting
   * the system's clock cannot delay a scan. Default `performance.now`.
   */
  readonly now?: () => number;
}

/** When the next scan is planned, and why. */
interface Plan {
  readonly at: number;
  /** A change may move a plan that it made, and may only bring forward a timed one. */
  readonly kind: "change" | "timed";
}

interface EndedScan {
  readonly startedAt: number;
  readonly isFull: boolean;
  readonly failed: boolean;
}

/**
 * Runs `onChange` once at startup, again right after, after changes under `downloads/` have
 * settled, and on a timer for the cases where no event comes. A change during a scan causes
 * exactly one more.
 */
export class DownloadsWatcher {
  readonly #options: DownloadsWatcherOptions;
  readonly #abort = new AbortController();
  readonly #reported = new Set<string>();
  #watcher: FolderWatcher | null = null;
  #timer: NodeJS.Timeout | null = null;
  #plan: Plan | null = null;
  #running: Promise<void> | null = null;
  /** When the first change since the last scan started came, to cap how long they hold it back. */
  #firstChangeAt: number | null = null;
  /** The longest delay that was asked for by changes during the scan that is running. */
  #delayDuringScan = 0;
  /** When the next full scan is due, for a rescan or a retry. Null before the first scan. */
  #fullDueAt: number | null = null;
  /** When the timer runs a full scan, unless a change brings one forward. */
  #timedAt = Number.POSITIVE_INFINITY;
  /** No scan that a change caused starts before this. */
  #pauseEndsAt = Number.NEGATIVE_INFINITY;
  #stopped = false;

  readonly #now: () => number;

  constructor(options: DownloadsWatcherOptions) {
    this.#options = options;
    this.#now = options.now ?? (() => performance.now());
  }

  /**
   * Starts watching, runs the first scan, and plans a second one. The system can drop the events
   * of the first moments after a watch opens (seen on macOS), so a file that arrived just after
   * the first scan read the folder would be missed until the next rescan.
   */
  async start(): Promise<void> {
    if (this.#watcher !== null || this.#stopped) {
      throw new Error("The watcher can only be started once, and not after it was stopped.");
    }
    const { downloadsDir, debounceMs, watchFolder = watch } = this.#options;
    const watcher = watchFolder(downloadsDir, {
      ignoreInitial: true,
      // A link is a file like any other, and following it could leave the library.
      followSymlinks: false,
      // Discovery accepts names that end in `~`, which this would hide as an editor's backup.
      atomic: false,
      ignored: (path) => isIgnoredPath(downloadsDir, path),
    });
    this.#watcher = watcher;
    watcher.on("error", (error: unknown) => this.#reportWatchError(error));
    await new Promise<void>((resolve) => watcher.once("ready", resolve));
    // A stop during startup has already closed the watcher, and then nothing may run.
    if (this.#stopped) return;
    // Any kind of event, because a sidecar or a file inside a folder pack changes a pack too.
    watcher.on("all", () => this.request(debounceMs));
    await this.#run(true);
    this.request(debounceMs);
  }

  /**
   * Plans a scan `delayMs` from now. It never delays a scan that is planned for a timer, and it
   * delays one that changes planned by at most `maxWaitMs` since the first change, or until the
   * pause after the last scan is over. Does nothing after `stop()`.
   */
  request(delayMs: number): void {
    if (this.#stopped) return;
    const now = this.#now();
    this.#firstChangeAt ??= now;
    if (this.#running !== null) {
      // Planned when the scan ends, and with the longest delay that was asked for.
      this.#delayDuringScan = Math.max(this.#delayDuringScan, delayMs);
      return;
    }
    this.#planChange(now, delayMs);
  }

  /** Aborts the scan that is running and waits for it to end. Nothing starts after this. */
  async stop(): Promise<void> {
    this.#stopped = true;
    this.#abort.abort();
    this.#clearTimer();
    await this.#watcher?.close();
    await this.#running;
  }

  #planChange(now: number, delayMs: number): void {
    const latest = (this.#firstChangeAt ?? now) + (this.#options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS);
    let at = Math.min(now + delayMs, latest);
    if (this.#plan?.kind === "change") at = Math.min(Math.max(at, this.#plan.at), latest);
    // Without the pause, scans that take longer than the maximum wait would never stop while
    // changes keep coming.
    at = Math.max(at, this.#pauseEndsAt);
    if (this.#timedAt <= at) this.#arm({ at: this.#timedAt, kind: "timed" });
    else this.#arm({ at, kind: "change" });
  }

  #arm(plan: Plan): void {
    this.#clearTimer();
    this.#plan = plan;
    this.#timer = setTimeout(() => void this.#run(plan.kind === "timed"), plan.at - this.#now());
  }

  #clearTimer(): void {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    this.#plan = null;
  }

  #run(isTimed: boolean): Promise<void> {
    this.#clearTimer();
    this.#firstChangeAt = null;
    this.#delayDuringScan = 0;
    const isFull = isTimed || this.#fullDueAt === null;
    const startedAt = this.#now();
    const running = (async () => {
      const failed = await this.#scan(isFull);
      // Cleared before anything is planned, so no request can fall between the two.
      this.#running = null;
      this.#planAfterScan({ startedAt, isFull, failed });
    })();
    this.#running = running;
    return running;
  }

  /** Tells whether it failed. Never rejects, so a failed scan cannot end the process. */
  async #scan(isFull: boolean): Promise<boolean> {
    try {
      await this.#options.onChange({ signal: this.#abort.signal, isFull });
      return false;
    } catch (error) {
      // A scan that was stopped by `stop()` is the answer to a request, not a failure.
      if (this.#abort.signal.aborted) return false;
      this.#options.onError(error);
      return true;
    }
  }

  /**
   * The next full scan is due an interval after the last one that worked, or the retry time after
   * one that failed, whatever scans changes cause in between. A failed scan of the other kind is
   * also tried again after the retry time, as a full one.
   */
  #planAfterScan(last: EndedScan): void {
    if (this.#stopped) return;
    const { rescanMs = DEFAULT_RESCAN_MS, retryMs = DEFAULT_RETRY_MS } = this.#options;
    const now = this.#now();
    this.#pauseEndsAt = now + Math.min(now - last.startedAt, MAX_PAUSE_MS);
    if (last.isFull || this.#fullDueAt === null) {
      this.#fullDueAt = now + (last.failed ? retryMs : rescanMs);
    }
    const due = Math.max(now, this.#fullDueAt);
    this.#timedAt = last.failed ? Math.min(due, now + retryMs) : due;
    if (this.#firstChangeAt === null) this.#arm({ at: this.#timedAt, kind: "timed" });
    else this.#planChange(now, this.#delayDuringScan);
  }

  #reportWatchError(cause: unknown): void {
    const error = (
      cause instanceof Error ? cause : new Error(String(cause))
    ) as NodeJS.ErrnoException;
    const { code, path } = error;
    // The limit for watched folders belongs to the system, so it is told once, not for each folder.
    const key = code === "ENOSPC" ? code : `${code ?? ""}\0${path ?? ""}`;
    if (this.#reported.has(key)) return;
    this.#reported.add(key);
    this.#options.onWatchError(error);
  }
}

/**
 * True for what discovery ignores, anywhere below `downloads/`, so a hidden folder hides its
 * contents. The folder itself and the folders above it are never ignored.
 */
export function isIgnoredPath(downloadsDir: string, path: string): boolean {
  const inside = relative(downloadsDir, path);
  if (inside === "" || inside === ".." || inside.startsWith(`..${sep}`)) return false;
  return inside.split(sep).some(isIgnoredName);
}
