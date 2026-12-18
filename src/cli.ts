#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";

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
import { scanDownloads } from "./import/scan.ts";
import { type JobHandler, JobRunner } from "./jobs/job-runner.ts";
import { toPrintable } from "./printable.ts";
import {
  type ArchiveRow,
  countArchivesByState,
  getArchiveReport,
  IMPORT_JOB,
  listArchives,
  retryFailedArchive,
} from "./query/archives.ts";
import { countDuplicateFiles } from "./query/assets.ts";
import { countPacksByStatus } from "./query/packs.ts";
import { APPLY_SIDECAR_JOB, requestSidecar } from "./query/sidecars.ts";
import type { SidecarReport } from "./sidecar/apply.ts";
import { watchCommand } from "./watch-command.ts";

const SETTLE_MS = 2000;
const DATABASE_FILE = "satchel.sqlite";
/** A sidecar can name any number of files that do not exist. */
const MAX_PATHS_SHOWN = 20;
const OWNER: Actor = { source: "human", name: "owner" };

const USAGE = `Usage: satchel <command>

  import                    Scan the downloads folder once and import what is new.
  watch                     Keep importing what arrives in the downloads folder, until stopped.
  status                    Show counts, and the archives that are held or failed.
  held import|ignore <id…>  Import possible updates as separate packs, or ignore them.
  retry <id…>               Try failed archives again.
  apply-sidecar <id…>       Apply the changed sidecars of imported archives.
`;

type Write = (text: string) => void;
type PrintLine = (text: string) => void;

interface Session {
  readonly ctx: Context;
  readonly config: Config;
  readonly line: PrintLine;
}

interface Command {
  /** Commands that change the library need it to themselves (spec §2). The others only read. */
  readonly changesLibrary: boolean;
  /** Resolves to the exit code. */
  readonly run: (session: Session) => Promise<number>;
}

/** Runs one command. Exits 0 on success, 1 when something failed, and 2 on a wrong command. */
export async function runCli(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  write: Write,
): Promise<number> {
  const command = parseCommand(argv);
  if (command === null) {
    write(USAGE);
    return 2;
  }
  // Much of what is printed came out of an archive, so every line passes through here.
  const line: PrintLine = (text) => write(`${toPrintable(text)}\n`);
  try {
    const config = loadConfig(env);
    const run = command.changesLibrary ? runWithLock : runReading;
    return await run(command, config, line);
  } catch (error) {
    line(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

async function runWithLock(command: Command, config: Config, line: PrintLine): Promise<number> {
  await mkdir(config.dataDir, { recursive: true });
  // The lock comes before the database, so a command that is refused changes nothing at all.
  const lock = acquireLibraryLock(config.dataDir);
  try {
    const db = await openDatabase(join(config.dataDir, DATABASE_FILE));
    try {
      return await command.run({ ctx: createContext(db, OWNER), config, line });
    } finally {
      await db.destroy();
    }
  } finally {
    lock.release();
  }
}

async function runReading(command: Command, config: Config, line: PrintLine): Promise<number> {
  const db = await openDatabaseForReading(join(config.dataDir, DATABASE_FILE));
  if (db === null) {
    line("Nothing has been imported yet.");
    return 0;
  }
  try {
    return await command.run({ ctx: createContext(db, OWNER), config, line });
  } finally {
    await db.destroy();
  }
}

function parseCommand(argv: readonly string[]): Command | null {
  let positionals: string[];
  try {
    positionals = parseArgs({ args: [...argv], allowPositionals: true }).positionals;
  } catch {
    // An unknown option is answered with the usage, like an unknown command.
    return null;
  }
  const [name, ...rest] = positionals;
  if (name === "import" && rest.length === 0) return { changesLibrary: true, run: importCommand };
  if (name === "watch" && rest.length === 0) {
    return {
      changesLibrary: true,
      run: (session) => watchCommand(session, { settleMs: SETTLE_MS }),
    };
  }
  if (name === "status" && rest.length === 0) return { changesLibrary: false, run: statusCommand };
  if (name === "retry" && rest.length > 0) {
    return { changesLibrary: true, run: (session) => retryCommand(session, rest) };
  }
  if (name === "apply-sidecar" && rest.length > 0) {
    return { changesLibrary: true, run: (session) => applySidecarCommand(session, rest) };
  }
  const [decision, ...ids] = rest;
  if (name === "held" && (decision === "import" || decision === "ignore") && ids.length > 0) {
    return { changesLibrary: true, run: (session) => heldCommand(session, decision, ids) };
  }
  return null;
}

async function importCommand(session: Session): Promise<number> {
  const { ctx, config, line } = session;
  const scan = await scanDownloads(ctx, config, { settleMs: SETTLE_MS });
  line(`Scan → ${scan.queued} queued, ${scan.known} known, ${scan.moved} moved.`);
  listUnder(session, "Not ready yet, still changing", scan.unsettled);
  listUnder(session, "Skipped, could not be read in downloads", scan.unreadable);
  listUnder(session, "Not checked for missing files, could not be read", scan.unreadablePacks);
  listUnder(session, "Loose files, not imported", scan.looseFiles);
  const code = await runJobs(session);
  listSidecars(session, await listArchives(ctx));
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

async function applySidecarCommand(session: Session, ids: readonly string[]): Promise<number> {
  await inTransaction(session.ctx, async (tx) => {
    for (const id of ids) await requestSidecar(tx, id);
  });
  return runJobs(session);
}

/** Runs the queue until it is empty and reports on the archives this run handled. */
async function runJobs(session: Session): Promise<number> {
  const { ctx, config, line } = session;
  const handled: HandledArchives = {
    [IMPORT_JOB]: new Map(),
    [APPLY_SIDECAR_JOB]: new Map(),
    unchanged: new Set(),
  };
  let isFatal = false;
  const runner = new JobRunner({
    ctx,
    concurrency: config.jobConcurrency,
    handlers: recordingHandlers(createImportHandlers(ctx, config), handled),
    onFatal: (error) => {
      isFatal = true;
      line(`The job runner stopped: ${error.message}`);
    },
  });
  try {
    await runner.start();
    await runner.idle();
  } catch (error) {
    // The fatal error was reported above. Anything else is a bug and must not pass as one.
    if (!isFatal) throw error;
  }
  // Handlers still running must settle before the database closes under them.
  await Promise.allSettled([runner.stop()]);
  if (isFatal) return 1;
  await reportJobs(session, handled);
  const errors = [...handled[IMPORT_JOB].values(), ...handled[APPLY_SIDECAR_JOB].values()];
  return errors.every((error) => error === null) ? 0 : 1;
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

async function reportJobs(session: Session, handled: HandledArchives): Promise<void> {
  const { ctx } = session;
  const paths = new Map((await listArchives(ctx)).map((row) => [row.id, row.path]));
  const pathOf = (id: string): string => paths.get(id) ?? "unknown archive";
  const imports = handled[IMPORT_JOB];
  const sidecars = await reportImports(session, imports);
  for (const [id, error] of handled[APPLY_SIDECAR_JOB]) {
    if (handled.unchanged.has(id)) continue;
    const text = error === null ? await getArchiveReport(ctx, id) : null;
    const report = text === null ? null : (JSON.parse(text) as ImportReport).sidecar;
    if (report) sidecars.set(id, report);
  }
  reportSidecars(session, sidecars, pathOf);
  listUnder(
    session,
    "Sidecars that did not change, so nothing was applied",
    [...handled.unchanged].map((id) => `${id} ${pathOf(id)}`),
  );
  const failures = [...imports, ...handled[APPLY_SIDECAR_JOB]].filter(
    ([, error]) => error !== null,
  );
  listUnder(
    session,
    "Failed",
    failures.map(([id, error]) => `${id} ${pathOf(id)} → ${error}`),
  );
}

/** Prints the totals of the imports, and returns what their sidecars did by archive. */
async function reportImports(
  { ctx, line }: Session,
  handled: ReadonlyMap<string, string | null>,
): Promise<Map<string, SidecarReport>> {
  const sidecars = new Map<string, SidecarReport>();
  if (handled.size === 0) {
    line("Archives → nothing to import.");
    return sidecars;
  }
  const totals = { files: 0, assets: 0, animations: 0, ignored: 0, warnings: 0 };
  let imported = 0;
  let held = 0;
  let failed = 0;
  for (const [id, error] of handled) {
    if (error !== null) {
      failed += 1;
      continue;
    }
    const text = await getArchiveReport(ctx, id);
    if (text === null) {
      held += 1;
      continue;
    }
    imported += 1;
    const report = JSON.parse(text) as ImportReport;
    totals.files += report.files;
    totals.assets += report.assets;
    totals.animations += report.animations;
    totals.ignored += report.ignored;
    totals.warnings += report.warnings.length;
    if (report.sidecar) sidecars.set(id, report.sidecar);
  }
  line(`Archives → ${imported} imported, ${held} held as possible updates, ${failed} failed.`);
  line(
    `Contents → ${totals.files} files, ${totals.assets} assets, ${totals.animations} animations, ${totals.ignored} ignored, ${totals.warnings} warnings.`,
  );
  return sidecars;
}

/** Prints what the applied sidecars did, and every path and term that a person may want to fix. */
function reportSidecars(
  session: Session,
  reports: ReadonlyMap<string, SidecarReport>,
  pathOf: (id: string) => string,
): void {
  if (reports.size === 0) return;
  const all = [...reports.values()];
  const matched = all.reduce((sum, report) => sum + report.matchedEntries, 0);
  const ignored = all.reduce((sum, report) => sum + report.ignoredEntries.length, 0);
  session.line(
    `Sidecars → ${reports.size} applied, ${matched} entries matched, ${ignored} ignored.`,
  );
  const listPaths = (title: string, pick: (report: SidecarReport) => readonly string[]): void =>
    listUnder(
      session,
      title,
      [...reports].flatMap(([id, report]) => {
        const items = pick(report);
        const shown: string[] = items.slice(0, MAX_PATHS_SHOWN);
        if (items.length > shown.length) shown.push(`${items.length - shown.length} more`);
        return shown.map((item) => `${pathOf(id)} → ${item}`);
      }),
    );
  listPaths("Sidecar paths without a file in the pack", (report) => report.unmatchedPaths);
  listPaths("Sidecar paths that could be more than one file", (report) => report.ambiguousPaths);
  listPaths("Sidecar warnings", (report) => report.warnings);
  // Many sidecars can name the same license, and one mention of each difference is enough.
  const conflicts = new Set(all.flatMap((report) => report.licenseConflicts));
  listUnder(session, "License terms that were not changed", [...conflicts]);
}

/** Lists the sidecars that wait for a person. */
function listSidecars(session: Session, rows: readonly ArchiveRow[]): void {
  listUnder(
    session,
    "Sidecars that changed, waiting for apply-sidecar",
    rows.filter((row) => row.sidecar_pending === 1).map((row) => `${row.id} ${row.path}`),
  );
  listUnder(
    session,
    "Sidecars that could not be used",
    rows
      .filter((row) => row.sidecar_error !== null)
      .map((row) => `${row.id} ${row.path} → ${row.sidecar_error}`),
  );
}

async function statusCommand(session: Session): Promise<number> {
  const { ctx, line } = session;
  const archives = await countArchivesByState(ctx);
  const packs = await countPacksByStatus(ctx);
  line(`Archives → ${joinCounts(archives.map((row) => [row.state, row.count]))}`);
  line(`Packs → ${joinCounts(packs.map((row) => [row.status, row.count]))}`);
  line(`Duplicate files → ${await countDuplicateFiles(ctx)}`);
  const rows = await listArchives(ctx);
  listUnder(
    session,
    "Held as possible updates",
    rows.filter((row) => row.state === "held").map((row) => `${row.id} ${row.path}`),
  );
  listUnder(
    session,
    "Failed",
    rows
      .filter((row) => row.state === "failed")
      .map((row) => `${row.id} ${row.path} → ${row.error}`),
  );
  listSidecars(session, rows);
  return 0;
}

function joinCounts(counts: readonly (readonly [string, number])[]): string {
  return counts.map(([name, count]) => `${name} ${count}`).join(", ") || "none";
}

function listUnder({ line }: Session, title: string, items: readonly string[]): void {
  if (items.length === 0) return;
  line(`${title}:`);
  for (const item of items) line(`  ${item}`);
}

// True only when this file is the program, through the `satchel` link too, and not an import.
if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === import.meta.filename) {
  process.exitCode = await runCli(process.argv.slice(2), process.env, (text) => {
    process.stdout.write(text);
  });
}
