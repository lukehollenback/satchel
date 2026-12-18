import { relative, sep } from "node:path";

import { type FSWatcher, watch } from "chokidar";

import { isIgnoredName } from "./import/discover.ts";

/**
 * File system events are not reliable on network drives and in some container setups, so a full
 * rescan also runs on this interval (spec §2).
 */
export const DEFAULT_RESCAN_MS = 10 * 60 * 1000;
/** How long a failed scan waits before it is tried again, unless a change comes first. */
export const DEFAULT_RETRY_MS = 60 * 1000;

export interface DownloadsWatcherOptions {
  readonly downloadsDir: string;
  /** Runs a scan. Scans never overlap. A scan that throws is reported to `onError`. */
  readonly onChange: () => Promise<void>;
  /** Told about every failed scan and every error of the system's watcher. Never silent. */
  readonly onError: (error: unknown) => void;
  /** How long a run waits for more changes to arrive, so a copy of many files is one scan. */
  readonly debounceMs: number;
  /** Scans again after this long without any other scan. */
  readonly rescanMs?: number;
  /** Scans again after this long when the last scan failed. */
  readonly retryMs?: number;
}

/**
 * Runs `onChange` once at startup, after changes under `downloads/` have settled, and on a timer
 * for the cases where no event comes. A change during a scan causes exactly one more.
 */
export class DownloadsWatcher {
  readonly #options: DownloadsWatcherOptions;
  #watcher: FSWatcher | null = null;
  #timer: NodeJS.Timeout | null = null;
  #running: Promise<void> | null = null;
  #again = false;
  #stopped = false;

  constructor(options: DownloadsWatcherOptions) {
    this.#options = options;
  }

  /** Starts watching, then runs the first scan, which waits for the system's first report. */
  async start(): Promise<void> {
    if (this.#watcher !== null || this.#stopped) {
      throw new Error("The watcher can only be started once, and not after it was stopped.");
    }
    const { downloadsDir, onError } = this.#options;
    const watcher = watch(downloadsDir, {
      ignoreInitial: true,
      // A link is a file like any other, and following it could leave the library.
      followSymlinks: false,
      ignored: (path) => isIgnoredPath(downloadsDir, path),
    });
    this.#watcher = watcher;
    await new Promise<void>((resolve, reject) => {
      watcher.once("error", reject);
      watcher.once("ready", () => {
        watcher.off("error", reject);
        resolve();
      });
    }).catch(async (error: unknown) => {
      await watcher.close();
      throw error;
    });
    // A stop during startup has already closed the watcher, and then nothing may run.
    if (this.#stopped) return;
    watcher.on("error", onError);
    // Any kind of event, because a sidecar or a file inside a folder pack changes a pack too.
    watcher.on("all", () => this.request(this.#options.debounceMs));
    await this.#run();
  }

  /** Scans after `delayMs`, in place of any scan that was waiting. Does nothing after `stop()`. */
  request(delayMs: number): void {
    if (this.#stopped) return;
    if (this.#running !== null) {
      this.#again = true;
      return;
    }
    this.#schedule(delayMs);
  }

  /** Waits for the scan that is running, if any. Nothing starts after this is called. */
  async stop(): Promise<void> {
    this.#stopped = true;
    this.#clearTimer();
    await this.#watcher?.close();
    await this.#running;
  }

  #schedule(delayMs: number): void {
    this.#clearTimer();
    this.#timer = setTimeout(() => void this.#run(), delayMs);
  }

  #clearTimer(): void {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
  }

  #run(): Promise<void> {
    this.#clearTimer();
    this.#again = false;
    this.#running = this.#scan().finally(() => {
      this.#running = null;
    });
    return this.#running;
  }

  /** Never rejects, so a failed scan cannot end the process. */
  async #scan(): Promise<void> {
    const { onChange, onError, debounceMs, rescanMs = DEFAULT_RESCAN_MS } = this.#options;
    let next = this.#options.retryMs ?? DEFAULT_RETRY_MS;
    try {
      await onChange();
      next = rescanMs;
    } catch (error) {
      onError(error);
    }
    if (this.#stopped) return;
    this.#schedule(this.#again ? debounceMs : next);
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
