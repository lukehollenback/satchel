import { type BackupHandlers, createBackupHandlers } from "./backup/jobs.ts";
import {
  describeExport,
  describeHeld,
  describeMissingCopy,
  type PrintLine,
  readReport,
  statusHint,
} from "./command-output.ts";
import type { Config } from "./config.ts";
import type { Context } from "./context.ts";
import { createImportHandlers } from "./import/import-archive.ts";
import { countWarnings } from "./import/pack-findings.ts";
import { scanDownloads } from "./import/scan.ts";
import { type JobHandler, JobRunner } from "./jobs/job-runner.ts";
import { createLicenseCopyHandler, PAGES_ASIDE } from "./licenses/copy-job.ts";
import type { PageReader } from "./licenses/read-page.ts";
import { toPrintable } from "./printable.ts";
import { getImportTarget, IMPORT_JOB } from "./query/archives.ts";
import { enqueueLicenseCopies, LICENSE_COPY_JOB } from "./query/license-copy-jobs.ts";
import { EXPORT_JOB, readExport } from "./query/sidecar-exports.ts";
import { APPLY_SIDECAR_JOB, RESTORE_JOB } from "./query/sidecars.ts";
import { DownloadsWatcher, type WatchFolder } from "./watcher.ts";

const DEBOUNCE_MS = 1000;

export interface WatchSession {
  readonly ctx: Context;
  readonly config: Config;
  readonly line: PrintLine;
  /** Reads the pages of licenses. Null when none may be read. */
  readonly readPage: PageReader | null;
}

/** What `process` offers, so tests can send a signal without stopping the test process. */
export interface ProcessSignals {
  on(signal: "SIGINT" | "SIGTERM", listener: () => void): void;
  off(signal: "SIGINT" | "SIGTERM", listener: () => void): void;
  /** Ends the program at once. */
  exit(code: number): void;
}

export interface WatchOptions {
  /** How long a scan waits for a file that is still being copied. */
  readonly settleMs: number;
  /** How long to wait for more changes before scanning. */
  readonly debounceMs?: number;
  readonly rescanMs?: number;
  readonly retryMs?: number;
  /** Replaces the system's file watching, for tests. */
  readonly watchFolder?: WatchFolder;
  /** Replaces the handlers of the jobs, for tests. */
  readonly handlers?: Readonly<Record<string, JobHandler>>;
  readonly signals?: ProcessSignals;
  readonly companion?: Companion;
}

/** Something that runs for as long as the watcher does, as the HTTP server of `serve`. */
export interface Companion {
  /** Comes before any work. When it rejects, nothing is imported, and the message is printed. */
  start(watching: CompanionHooks): Promise<void>;
  /** Resolves when it uses the library no more. Called once, also after a start that failed. */
  stop(): Promise<void>;
}

export interface CompanionHooks {
  /** Tells the runner that there is a new job. */
  readonly wake: () => void;
  /** Has `downloads/` scanned soon, because something arrived in it. */
  readonly scan: () => void;
  /** Ends the command with an error, because half of it must not look like all of it. */
  readonly fail: (error: Error) => void;
}

type Signal = "SIGINT" | "SIGTERM";
const SIGNALS: readonly Signal[] = ["SIGINT", "SIGTERM"];

/**
 * Imports whatever arrives in `downloads/` until it is stopped (spec §2). Resolves to the exit
 * code: 0 after a stop that a signal asked for, and 1 when the runner or the watcher failed,
 * because a process that does nothing must not look like one that works.
 */
export async function watchCommand(session: WatchSession, options: WatchOptions): Promise<number> {
  const { ctx, config, readPage } = session;
  const signals = options.signals ?? processSignals();
  const say = (text: string): void => session.line(toPrintable(text));

  let fatal: Error | null = null;
  const stopRequested = deferred();
  const runner = new JobRunner({
    ctx,
    concurrency: config.jobConcurrency,
    handlers: {
      ...reportingHandlers(ctx, options.handlers ?? createImportHandlers(ctx, config), say),
      ...reportingBackups(ctx, createBackupHandlers(ctx, config), say),
      [LICENSE_COPY_JOB]: reportingPages(ctx, readPage, say),
    },
    aside: PAGES_ASIDE,
    onFatal: (error) => {
      fatal = error;
      say(`The job runner stopped: ${error.message}`);
      stopRequested.resolve();
    },
  });
  const unreadable = new Findings();
  const unreadablePacks = new Findings();
  const looseFiles = new Findings();
  const waitingSidecars = new Findings();
  const { debounceMs = DEBOUNCE_MS } = options;
  let hasScanned = false;
  const watcher: DownloadsWatcher = new DownloadsWatcher({
    downloadsDir: config.downloadsDir,
    debounceMs,
    ...(options.rescanMs === undefined ? {} : { rescanMs: options.rescanMs }),
    ...(options.retryMs === undefined ? {} : { retryMs: options.retryMs }),
    ...(options.watchFolder === undefined ? {} : { watchFolder: options.watchFolder }),
    onChange: async ({ signal, isFull }) => {
      hasScanned = true;
      const scan = await scanDownloads(ctx, config, {
        settleMs: options.settleMs,
        signal,
        // Each archive can start as soon as it is recorded, and a scan that a change caused
        // leaves the slow look for missing files to the periodic ones.
        onQueued: () => runner.wake(),
        checkMissing: isFull,
      });
      runner.wake();
      for (const path of unreadable.onlyNew(scan.unreadable)) {
        say(`Could not be read in downloads → ${path}`);
      }
      // Only a full scan looks at the packs, so the others say nothing about them.
      for (const path of isFull ? unreadablePacks.onlyNew(scan.unreadablePacks) : []) {
        say(`Pack folder that could not be read, so its files were not checked → ${path}`);
      }
      for (const path of looseFiles.onlyNew(scan.looseFiles)) {
        say(`Loose file, not imported → ${path}`);
      }
      for (const path of waitingSidecars.onlyNew(scan.waitingSidecars)) {
        say(`Sidecar that waits for its archive → ${path}`);
      }
      // Something was still being copied, and no event is certain to say when it is done.
      if (scan.unsettled.length > 0) watcher.request(options.settleMs);
    },
    onError: (error) => {
      const reason = error instanceof Error ? error.message : String(error);
      say(`Scan failed, trying again later → ${reason}`);
    },
    onWatchError: (error) => say(describeWatchError(error, config.downloadsDir)),
  });

  let isStopping = false;
  const onSignal = (): void => {
    if (isStopping) {
      signals.exit(1);
      return;
    }
    isStopping = true;
    say("Stopping, after the imports that are running. Stop again to quit at once.");
    stopRequested.resolve();
  };
  for (const signal of SIGNALS) signals.on(signal, onSignal);

  try {
    await options.companion?.start({
      wake: () => runner.wake(),
      scan: () => {
        // The first scan is still to come otherwise. It finds everything, and may not run twice.
        if (hasScanned) watcher.request(debounceMs);
      },
      fail: (error) => {
        fatal ??= error;
        say(error.message);
        stopRequested.resolve();
      },
    });
    // Pages that were not read before, for example because Satchel was not allowed to.
    if (readPage !== null) await enqueueLicenseCopies(ctx);
    await runner.start();
    say(`Watching "${config.downloadsDir}". Stop with Ctrl-C.`);
    const started = watcher.start();
    // After a stop that came first, the start may never finish, and nobody is left to hear of it.
    started.catch(() => {});
    await Promise.race([started, stopRequested.promise]);
    await stopRequested.promise;
  } catch (error) {
    // A runner that could not start has told `onFatal`. Anything else is told here.
    if (fatal === null) {
      fatal = error instanceof Error ? error : new Error(String(error));
      say(`Satchel stopped: ${fatal.message}`);
    }
  } finally {
    // The runner claims nothing more at once, and the watcher scans nothing more. Imports that
    // are running finish, because an import that is cut off is only recovered at the next start.
    await Promise.all([
      watcher.stop(),
      settled(runner.stop(), () => fatal),
      options.companion?.stop(),
    ]);
    for (const signal of SIGNALS) signals.off(signal, onSignal);
  }
  say("Stopped.");
  return fatal === null ? 0 : 1;
}

/** Remembers what the last scan found, because every scan finds the same things again. */
class Findings {
  #last: ReadonlySet<string> = new Set();

  /** Those that the last scan did not find. One that went away and came back is new again. */
  onlyNew(paths: readonly string[]): readonly string[] {
    const last = this.#last;
    this.#last = new Set(paths);
    return paths.filter((path) => !last.has(path));
  }
}

/** What a person needs to know when the system cannot watch a folder, and what covers for it. */
function describeWatchError(error: NodeJS.ErrnoException, downloadsDir: string): string {
  if (error.code === "ENOSPC") {
    return `The system's limit for watched folders is reached (ENOSPC), so not every folder in "${downloadsDir}" is watched, and some changes wait for the rescan every 10 minutes. On Linux, raise fs.inotify.max_user_watches.`;
  }
  const where = error.path === undefined ? "" : ` "${error.path}"`;
  return `The folder${where} cannot be watched (${error.code ?? error.message}), so its changes wait for the rescan every 10 minutes.`;
}

/** Waits for a promise whose only rejection can be the runner's fatal error, which was reported. */
async function settled(work: Promise<void>, fatal: () => Error | null): Promise<void> {
  try {
    await work;
  } catch (error) {
    if (error !== fatal()) throw error;
  }
}

/** Saves the pages of licenses, and prints one line for each that was saved or needs a person. */
function reportingPages(
  ctx: Context,
  readPage: PageReader | null,
  say: (text: string) => void,
): JobHandler {
  const copyLicense = createLicenseCopyHandler(ctx, readPage);
  return async (payload, start) => {
    try {
      const outcome = await copyLicense(payload, start);
      if (outcome === null) return;
      if (outcome.reason === null) say(`License text saved → ${outcome.name}`);
      else say(`License text needed → ${describeMissingCopy(outcome)}`);
    } catch (error) {
      // A stop is no failure. The page is read after the next start.
      if (!start.signal?.aborted) {
        say(`License text not saved → ${error instanceof Error ? error.message : String(error)}`);
      }
      throw error;
    }
  };
}

/** Wraps the jobs of backups so that a line is printed when an export or a restore is done. */
function reportingBackups(
  ctx: Context,
  handlers: BackupHandlers,
  say: (text: string) => void,
): Record<string, JobHandler> {
  return {
    ...handlers,
    [EXPORT_JOB]: async (payload, start) => {
      if ((await handlers[EXPORT_JOB](payload, start)) !== "finished") return;
      const done = await readExport(ctx);
      if (done) say(describeExport(done));
    },
    [RESTORE_JOB]: async (payload, start) => {
      const { archiveId } = payload as { archiveId: string };
      try {
        await handlers[RESTORE_JOB](payload, start);
      } catch (error) {
        // A stop is no failure. The pack is restored after the next start.
        if (!start.signal?.aborted) {
          const reason = error instanceof Error ? error.message : String(error);
          say(`Not restored → ${await pathOf(ctx, archiveId)} → ${reason}`);
        }
        throw error;
      }
      say(`Restored → ${await pathOf(ctx, archiveId)}`);
    },
  };
}

/** Wraps each handler so that one line is printed for every archive that finishes or fails. */
function reportingHandlers(
  ctx: Context,
  handlers: Readonly<Record<string, JobHandler>>,
  say: (text: string) => void,
): Record<string, JobHandler> {
  const wrap =
    (type: string, handler: JobHandler): JobHandler =>
    async (payload, start) => {
      const { archiveId } = payload as { archiveId: string };
      let outcome: unknown;
      try {
        outcome = await handler(payload, start);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        say(`Failed → ${archiveId} ${await pathOf(ctx, archiveId)} → ${reason}`);
        throw error;
      }
      say(await describeFinished(ctx, type, archiveId, outcome));
    };
  return Object.fromEntries(
    Object.entries(handlers).map(([type, handler]) => [type, wrap(type, handler)]),
  );
}

async function describeFinished(
  ctx: Context,
  type: string,
  archiveId: string,
  outcome: unknown,
): Promise<string> {
  const path = await pathOf(ctx, archiveId);
  if (type === APPLY_SIDECAR_JOB) {
    return outcome === "unchanged" ? `Sidecar unchanged → ${path}` : `Sidecar applied → ${path}`;
  }
  const target = await getImportTarget(ctx, archiveId);
  if (target.state === "held") {
    return `Held as a possible update → ${(await describeHeld(ctx, [target])).join()}`;
  }
  const report = await readReport(ctx, archiveId);
  const counts = report === null ? "" : ` (${report.files} files, ${report.assets} assets)`;
  const count = report === null ? 0 : countWarnings(report);
  const warnings =
    count === 0
      ? ""
      : `, with ${count} ${count === 1 ? "warning" : "warnings"}${statusHint(archiveId)}`;
  return `${type === IMPORT_JOB ? "Imported" : "Done"} → ${path}${counts}${warnings}`;
}

/** The path is only for the message, so a failed look must not fail a job or hide its error. */
async function pathOf(ctx: Context, archiveId: string): Promise<string> {
  try {
    return (await getImportTarget(ctx, archiveId)).path;
  } catch {
    return "unknown archive";
  }
}

function processSignals(): ProcessSignals {
  return {
    on: (signal, listener) => void process.on(signal, listener),
    off: (signal, listener) => void process.off(signal, listener),
    exit: (code) => process.exit(code),
  };
}

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
