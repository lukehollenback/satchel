#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { parseArgs } from "node:util";

import { readBuiltPages } from "./api/pages.ts";
import { removeSevenZipLeftovers } from "./archive/seven-zip-folder.ts";
import { createBackupHandlers } from "./backup/jobs.ts";
import {
  cutShort,
  describeContents,
  describeExport,
  describeHeld,
  describeMissingCopy,
  listUnder,
  type PrintLine,
  printSidecarReports,
  printUnusedFiles,
  printWaitingSidecars,
  readReport,
  statusHint,
  UNREADABLE_TITLE,
} from "./command-output.ts";
import { type Config, loadConfig } from "./config.ts";
import type { Actor, Context } from "./context.ts";
import {
  createContext,
  inTransaction,
  openDatabase,
  openDatabaseForReading,
} from "./db/database.ts";
import { acquireLibraryLock } from "./db/library-lock.ts";
import {
  createImportHandlers,
  type ImportHandlers,
  type ImportReport,
  releaseHeldArchive,
} from "./import/import-archive.ts";
import { countWarnings } from "./import/pack-findings.ts";
import { scanDownloads } from "./import/scan.ts";
import { type JobHandler, JobRunner } from "./jobs/job-runner.ts";
import { createLicenseCopyHandler, PAGES_ASIDE } from "./licenses/copy-job.ts";
import { createPageReader, type PageReader } from "./licenses/read-page.ts";
import { toPrintable } from "./printable.ts";
import { countWaitingJobs } from "./query/activity.ts";
import { IMPORT_JOB, listArchives, retryFailedArchive } from "./query/archives.ts";
import {
  countWaitingCopies,
  enqueueLicenseCopies,
  LICENSE_COPY_JOB,
  listMissingCopies,
} from "./query/license-copy-jobs.ts";
import { TEMP_FOLDER } from "./query/packs.ts";
import { readExport, requestExport } from "./query/sidecar-exports.ts";
import { APPLY_SIDECAR_JOB, requestSidecar } from "./query/sidecars.ts";
import { serveCommand } from "./serve-command.ts";
import type { SidecarReport } from "./sidecar/apply.ts";
import { archiveStatusCommand, type StatusSession, statusCommand } from "./status-command.ts";
import { finishUploads } from "./uploads/arrival.ts";
import { watchCommand } from "./watch-command.ts";

const SETTLE_MS = 2000;
/** The results are printed already, and the next start reads the pages that are left. */
const PAGES_TIMEOUT_MS = 2 * 60 * 1000;
const DATABASE_FILE = "satchel.sqlite";
/** Where `npm run build` puts the pages. */
const PAGES_DIR = join(import.meta.dirname, "../dist/web");
/** For each archive. Its import can have many warnings, and its sidecar many unknown paths. */
const MAX_ITEMS_SHOWN = 20;
const OWNER: Actor = { source: "human", name: "owner" };

const USAGE = `Usage: satchel <command>

  serve                     Answer the browser, and keep importing what arrives, until stopped.
  import                    Scan the downloads folder once and import what is new.
  watch                     Keep importing what arrives in the downloads folder, until stopped.
  status                    Show counts, and everything that waits for you.
  status <id>               Show one archive, with all warnings of its import.
  held import|ignore <id…>  Import possible updates as separate packs, or ignore them.
  retry <id…>               Try failed archives again.
  retry --all               Try every failed archive again.
  apply-sidecar <id…>       Apply the changed sidecars of imported archives.
  export                    Write the sidecar of every pack beside its archive, as a backup.
`;

type Write = (text: string) => void;

interface Session {
  readonly ctx: Context;
  readonly config: Config;
  readonly line: PrintLine;
  /** Null when no page of a license may be read. */
  readonly readPage: PageReader | null;
  readonly pagesTimeoutMs: number;
}

export interface CliOptions {
  /** Where the built pages are, for tests. */
  readonly pagesDir?: string;
  /** Replaces the reader of web pages, for tests. */
  readonly readPage?: PageReader;
  /** How long a command waits for all license pages together, for tests. */
  readonly pagesTimeoutMs?: number;
}

/** Runs a command and resolves to its exit code. */
type Command = (config: Config, line: PrintLine, options: CliOptions) => Promise<number>;

/** Runs one command. Exits 0 on success, 1 when something failed, and 2 on a wrong command. */
export async function runCli(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  write: Write,
  options: CliOptions = {},
): Promise<number> {
  const command = parseCommand(argv);
  if (command === null) {
    write(USAGE);
    return 2;
  }
  // Much of what is printed came out of an archive, so every line passes through here.
  const line: PrintLine = (text) => write(`${toPrintable(text)}\n`);
  try {
    return await command(loadConfig(env), line, options);
  } catch (error) {
    line(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

/** A command that changes the library, so it needs the library to itself (spec §2). */
function changing(run: (session: Session) => Promise<number>): Command {
  return async (config, line, options) => {
    await mkdir(config.dataDir, { recursive: true });
    // The lock comes before the database, so a command that is refused changes nothing at all.
    const lock = acquireLibraryLock(config.dataDir);
    try {
      await removeSevenZipLeftovers([config.downloadsDir, join(config.libraryRoot, TEMP_FOLDER)]);
      await finishUploads(config, line);
      const db = await openDatabase(join(config.dataDir, DATABASE_FILE), {
        onIndexBuild: () =>
          line("Building the search index for this version. A large library takes a while."),
      });
      try {
        const readPage = config.licenseFetch ? (options.readPage ?? createPageReader()) : null;
        const { pagesTimeoutMs = PAGES_TIMEOUT_MS } = options;
        const ctx = createContext(db, OWNER);
        return await run({ ctx, config, line, readPage, pagesTimeoutMs });
      } finally {
        await db.destroy();
      }
    } finally {
      lock.release();
    }
  };
}

/** A command that only reads, at any time. */
function reading(run: (session: StatusSession) => Promise<number>): Command {
  return async (config, line) => {
    const db = await openDatabaseForReading(join(config.dataDir, DATABASE_FILE));
    if (db === null) return run({ ctx: null, config, line });
    try {
      return await run({ ctx: createContext(db, OWNER), config, line });
    } finally {
      await db.destroy();
    }
  };
}

function parseCommand(argv: readonly string[]): Command | null {
  let positionals: string[];
  let isAll: boolean;
  try {
    const parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: { all: { type: "boolean", default: false } },
    });
    positionals = parsed.positionals;
    isAll = parsed.values.all;
  } catch {
    // An unknown option is answered with the usage, like an unknown command.
    return null;
  }
  const [name, ...rest] = positionals;
  if (isAll) {
    const isRetry = name === "retry" && rest.length === 0;
    return isRetry ? changing(retryAllCommand) : null;
  }
  if (name === "serve" && rest.length === 0) return openAndServe;
  if (name === "import" && rest.length === 0) return changing(importCommand);
  if (name === "export" && rest.length === 0) return changing(exportCommand);
  if (name === "watch" && rest.length === 0) {
    return changing((session) => watchCommand(session, { settleMs: SETTLE_MS }));
  }
  if (name === "status" && rest.length <= 1) {
    const [id] = rest;
    return reading(
      id === undefined ? statusCommand : (session) => archiveStatusCommand(session, id),
    );
  }
  if (name === "retry" && rest.length > 0)
    return changing((session) => retryCommand(session, rest));
  if (name === "apply-sidecar" && rest.length > 0) {
    return changing((session) => applySidecarCommand(session, rest));
  }
  const [decision, ...ids] = rest;
  if (name === "held" && (decision === "import" || decision === "ignore") && ids.length > 0) {
    return changing((session) => heldCommand(session, decision, ids));
  }
  return null;
}

const openAndServe: Command = async (config, line, options) => {
  // Without them nothing is opened or created (AC-A26).
  const pages = await readBuiltPages(options.pagesDir ?? PAGES_DIR);
  const serve = changing(async (session) => {
    // Requests that read get a connection of their own, so that no import holds them up (AC-A18).
    const db = await openDatabaseForReading(join(config.dataDir, DATABASE_FILE));
    if (db === null) throw new Error("The database is gone.");
    try {
      const reading = createContext(db, OWNER);
      return await serveCommand({ ...session, reading, pages }, { settleMs: SETTLE_MS });
    } finally {
      await db.destroy();
    }
  });
  return serve(config, line, options);
};

async function importCommand(session: Session): Promise<number> {
  const { ctx, config, line } = session;
  const scan = await scanDownloads(ctx, config, { settleMs: SETTLE_MS });
  line(`Scan → ${scan.queued} queued, ${scan.known} known, ${scan.moved} moved.`);
  listUnder(line, "Not ready yet, still changing", scan.unsettled);
  listUnder(line, UNREADABLE_TITLE, scan.unreadable);
  listUnder(line, "Not checked for missing files, could not be read", scan.unreadablePacks);
  printUnusedFiles(line, scan);
  const code = await runJobs(session);
  printWaitingSidecars(line, await listArchives(ctx));
  return code;
}

async function heldCommand(
  session: Session,
  decision: "import" | "ignore",
  ids: readonly string[],
): Promise<number> {
  // All or nothing, so a mistyped id never leaves half of a list decided.
  await inTransaction(session.ctx, async (tx) => {
    for (const id of ids) await releaseHeldArchive(tx, id, decision);
  });
  if (decision === "import") return runJobs(session);
  session.line(`Ignored → ${ids.length}.`);
  return 0;
}

async function retryCommand(session: Session, ids: readonly string[]): Promise<number> {
  await inTransaction(session.ctx, async (tx) => {
    for (const id of ids) await retryFailedArchive(tx, id);
  });
  return runJobs(session);
}

async function retryAllCommand(session: Session): Promise<number> {
  const rows = await listArchives(session.ctx);
  const failed = rows.filter((row) => row.state === "failed").map((row) => row.id);
  if (failed.length > 0) return retryCommand(session, failed);
  session.line("Nothing has failed.");
  return 0;
}

async function applySidecarCommand(session: Session, ids: readonly string[]): Promise<number> {
  await inTransaction(session.ctx, async (tx) => {
    for (const id of ids) await requestSidecar(tx, id);
  });
  return runJobs(session);
}

/** Work that was waiting already is done and told too, because it shares the queue (spec §6.5). */
async function exportCommand(session: Session): Promise<number> {
  const { ctx, line } = session;
  const waiting = await countWaitingJobs(ctx);
  await requestExport(ctx);
  const code = await runJobs(session, { isQuiet: waiting === 0 });
  const done = await readExport(ctx);
  if (done === null) throw new Error("The export is not in the database.");
  line(describeExport(done));
  listUnder(
    line,
    "Left out",
    cutShort(
      done.leftOut.map((pack) => `${pack.packName} → ${pack.reason}`),
      done.leftOut.length,
      "",
      done.leftOut.length + done.moreLeftOut,
    ),
  );
  return done.leftOut.length > 0 ? 1 : code;
}

/**
 * Runs the queue until it is empty and reports on the archives this run handled. Then it waits some
 * time for the pages of licenses. One that refuses, fails or is late is no error (AC-L25). `isQuiet`
 * says nothing about archives and their licenses.
 */
async function runJobs(session: Session, { isQuiet = false } = {}): Promise<number> {
  const { ctx, config, line, readPage } = session;
  const handled: HandledArchives = {
    [IMPORT_JOB]: new Map(),
    [APPLY_SIDECAR_JOB]: new Map(),
    unchanged: new Set(),
  };
  const copyErrors = new Set<string>();
  const copyLicense = createLicenseCopyHandler(ctx, readPage);
  if (readPage !== null) await enqueueLicenseCopies(ctx);
  let isFatal = false;
  const runner = new JobRunner({
    ctx,
    concurrency: config.jobConcurrency,
    handlers: {
      ...recordingHandlers(createImportHandlers(ctx, config), handled),
      ...createBackupHandlers(ctx, config),
      [LICENSE_COPY_JOB]: async (payload, start) => {
        try {
          await copyLicense(payload, start);
        } catch (error) {
          // A page that is left for the next start is no error.
          if (start.signal?.aborted && error === start.signal.reason) throw error;
          copyErrors.add(error instanceof Error ? error.message : String(error));
          throw error;
        }
      },
    },
    aside: PAGES_ASIDE,
    onFatal: (error) => {
      isFatal = true;
      line(`The job runner stopped: ${error.message}`);
    },
  });
  try {
    await runner.start();
    await runner.idle({ exceptAside: true });
    if (!isQuiet) await reportJobs(session, handled);
    await waitForPages(session, runner);
  } catch (error) {
    // The fatal error was reported above. Anything else is a bug and must not pass as one.
    if (!isFatal) throw error;
  } finally {
    // Handlers still running must settle before the database closes under them.
    await Promise.allSettled([runner.stop()]);
  }
  if (isFatal) return 1;
  if (readPage !== null) await reportLatePages(session);
  listUnder(line, "License texts that could not be saved", [...copyErrors]);
  if (!isQuiet) await reportMissingCopies(session);
  const errors = [...handled[IMPORT_JOB].values(), ...handled[APPLY_SIDECAR_JOB].values()];
  return copyErrors.size === 0 && errors.every((error) => error === null) ? 0 : 1;
}

/** Waits for all license pages together, but not for longer than a person would. */
async function waitForPages(session: Session, runner: JobRunner): Promise<void> {
  const { ctx, line, readPage, pagesTimeoutMs } = session;
  const count = await countWaitingCopies(ctx);
  if (readPage !== null && count > 0) {
    line(`Still reading ${count} license ${count === 1 ? "page" : "pages"}.`);
  }
  const timer = new AbortController();
  try {
    await Promise.race([
      runner.idle(),
      setTimeout(pagesTimeoutMs, undefined, { signal: timer.signal }),
    ]);
  } finally {
    timer.abort();
  }
}

async function reportLatePages({ ctx, line }: Session): Promise<void> {
  const count = await countWaitingCopies(ctx);
  if (count === 1) line("1 license page was not read in time. The next start reads it.");
  if (count > 1) line(`${count} license pages were not read in time. The next start reads them.`);
}

/** Names the licenses whose text only a person can add. */
async function reportMissingCopies({ ctx, line }: Session): Promise<void> {
  const missing = await listMissingCopies(ctx, { exceptWaiting: true });
  listUnder(
    line,
    missing.length === 1
      ? "1 license needs a person, because Satchel has no copy of its text"
      : `${missing.length} licenses need a person, because Satchel has no copy of their text`,
    cutShort(missing.map(describeMissingCopy), MAX_ITEMS_SHOWN),
  );
}

/** For each type of job, the archives one run worked on, each once, with the last error or null. */
type HandledArchives = Record<keyof ImportHandlers, Map<string, string | null>> & {
  /** Archives whose sidecar was the applied one already. */
  readonly unchanged: Set<string>;
};

/** Notes which archives were worked on, since the runner itself only knows jobs. */
function recordingHandlers(
  handlers: ImportHandlers,
  handled: HandledArchives,
): Record<keyof ImportHandlers, JobHandler> {
  const record =
    (type: keyof ImportHandlers): JobHandler =>
    async (payload, start) => {
      const { archiveId: id } = payload as { archiveId: string };
      try {
        if ((await handlers[type](payload, start)) === "unchanged") handled.unchanged.add(id);
        handled[type].set(id, null);
      } catch (error) {
        handled[type].set(id, error instanceof Error ? error.message : String(error));
        throw error;
      }
    };
  return { [IMPORT_JOB]: record(IMPORT_JOB), [APPLY_SIDECAR_JOB]: record(APPLY_SIDECAR_JOB) };
}

async function reportJobs({ ctx, line }: Session, handled: HandledArchives): Promise<void> {
  const rows = new Map((await listArchives(ctx)).map((row) => [row.id, row]));
  const pathOf = (id: string): string => rows.get(id)?.path ?? "unknown archive";
  const imports = handled[IMPORT_JOB];
  const reports = new Map<string, ImportReport>();
  for (const [id, error] of imports) {
    const report = error === null ? await readReport(ctx, id) : null;
    if (report !== null) reports.set(id, report);
  }
  // An import that ends without an error has written a report, unless it left the archive held.
  const held = [...imports]
    .filter(([id, error]) => error === null && !reports.has(id))
    .flatMap(([id]) => rows.get(id) ?? []);
  printTotals(line, imports.size, held.length, [...reports.values()]);
  for (const [id, report] of reports) {
    const total = countWarnings(report);
    const shown = cutShort(report.warnings, MAX_ITEMS_SHOWN, statusHint(id), total);
    listUnder(line, `Warnings of ${id} ${pathOf(id)}`, shown);
  }

  const sidecars = new Map<string, SidecarReport>();
  for (const [id, { sidecar }] of reports) if (sidecar) sidecars.set(id, sidecar);
  for (const [id, error] of handled[APPLY_SIDECAR_JOB]) {
    if (error !== null || handled.unchanged.has(id)) continue;
    const sidecar = (await readReport(ctx, id))?.sidecar;
    if (sidecar) sidecars.set(id, sidecar);
  }
  printSidecarReports(line, sidecars, pathOf, MAX_ITEMS_SHOWN);
  listUnder(
    line,
    "Sidecars that did not change, so nothing was applied",
    [...handled.unchanged].map((id) => `${id} ${pathOf(id)}`),
  );
  listUnder(line, "Held as possible updates", await describeHeld(ctx, held));
  if (held.length > 0) {
    line(
      'Use "satchel held import <id>" to keep such an archive as a pack of its own, or "satchel held ignore <id>" to leave it out.',
    );
  }
  const failures = [...imports, ...handled[APPLY_SIDECAR_JOB]].filter(
    ([, error]) => error !== null,
  );
  listUnder(
    line,
    "Failed",
    failures.map(([id, error]) => `${id} ${pathOf(id)} → ${error}`),
  );
}

function printTotals(
  line: PrintLine,
  archives: number,
  held: number,
  reports: readonly ImportReport[],
): void {
  if (archives === 0) {
    line("Archives → nothing to import.");
    return;
  }
  const failed = archives - held - reports.length;
  const total = (count: (report: ImportReport) => number): number =>
    reports.reduce((sum, report) => sum + count(report), 0);
  line(
    `Archives → ${reports.length} imported, ${held} held as possible updates, ${failed} failed.`,
  );
  line(
    describeContents({
      files: total((report) => report.files),
      assets: total((report) => report.assets),
      animations: total((report) => report.animations),
      ignored: total((report) => report.ignored),
      warnings: total(countWarnings),
    }),
  );
}

/**
 * Prints to the standard output until its reader stops reading, as `head` does. The command then
 * still finishes what it does, because an import must not be cut off by that (AC-A21).
 */
function writeWhileRead(): Write {
  let isRead = true;
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    // Windows can also report the closed pipe as the end of a file.
    if (error.code !== "EPIPE" && error.code !== "EOF") throw error;
    isRead = false;
  });
  return (text) => {
    if (isRead) process.stdout.write(text);
  };
}

// True only when this file is the program, through the `satchel` link too, and not an import.
if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === import.meta.filename) {
  process.exitCode = await runCli(process.argv.slice(2), process.env, writeWhileRead());
}
