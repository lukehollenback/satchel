#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { type Config, loadConfig } from "./config.ts";
import type { Actor, Context } from "./context.ts";
import { createContext, inTransaction, openDatabase } from "./db/database.ts";
import {
  createImportHandlers,
  type ImportReport,
  releaseHeldArchive,
} from "./import/import-archive.ts";
import { scanDownloads } from "./import/scan.ts";
import { type JobHandler, JobRunner } from "./jobs/job-runner.ts";
import {
  countArchivesByState,
  getArchiveReport,
  listArchives,
  retryFailedArchive,
} from "./query/archives.ts";
import { countDuplicateFiles } from "./query/assets.ts";
import { countPacksByStatus } from "./query/packs.ts";

const SETTLE_MS = 2000;
const DATABASE_FILE = "satchel.sqlite";
const OWNER: Actor = { source: "human", name: "owner" };

const USAGE = `Usage: satchel <command>

  import                    Scan the downloads folder once and import what is new.
  status                    Show counts, and the archives that are held or failed.
  held import|ignore <id…>  Import possible updates as separate packs, or ignore them.
  retry <id…>               Try failed archives again.
`;

type Write = (text: string) => void;

interface Session {
  readonly ctx: Context;
  readonly config: Config;
  readonly line: (text: string) => void;
}

/** Runs a command and resolves to its exit code. */
type Command = (session: Session) => Promise<number>;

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
  try {
    const config = loadConfig(env);
    await mkdir(config.dataDir, { recursive: true });
    const db = await openDatabase(join(config.dataDir, DATABASE_FILE));
    try {
      const line = (text: string): void => write(`${text}\n`);
      return await command({ ctx: createContext(db, OWNER), config, line });
    } finally {
      await db.destroy();
    }
  } catch (error) {
    write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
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
  if (name === "import" && rest.length === 0) return importCommand;
  if (name === "status" && rest.length === 0) return statusCommand;
  if (name === "retry" && rest.length > 0) return (session) => retryCommand(session, rest);
  const [decision, ...ids] = rest;
  if (name === "held" && (decision === "import" || decision === "ignore") && ids.length > 0) {
    return (session) => heldCommand(session, decision, ids);
  }
  return null;
}

async function importCommand(session: Session): Promise<number> {
  const { ctx, config, line } = session;
  const scan = await scanDownloads(ctx, config, { settleMs: SETTLE_MS });
  line(`Scan → ${scan.queued} queued, ${scan.known} known, ${scan.moved} moved.`);
  listUnder(session, "Not ready yet, still changing or unreadable", scan.unsettled);
  listUnder(session, "Loose files, not imported", scan.looseFiles);
  return runImports(session);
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
  if (decision === "import") return runImports(session);
  session.line(`Ignored → ${ids.length}.`);
  return 0;
}

async function retryCommand(session: Session, ids: readonly string[]): Promise<number> {
  await inTransaction(session.ctx, async (tx) => {
    for (const id of ids) await retryFailedArchive(tx, id);
  });
  return runImports(session);
}

/** Runs the queue until it is empty and reports on the archives this run handled. */
async function runImports(session: Session): Promise<number> {
  const { ctx, config, line } = session;
  const run: HandledArchives = { ids: [], failures: [] };
  let isFatal = false;
  const runner = new JobRunner({
    ctx,
    concurrency: config.jobConcurrency,
    handlers: recordingHandlers(createImportHandlers(ctx, config), run),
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
  await reportImports(session, run);
  return run.failures.length === 0 ? 0 : 1;
}

/** The archives one run worked on, and the errors of those that failed. */
interface HandledArchives {
  readonly ids: string[];
  readonly failures: { readonly id: string; readonly error: string }[];
}

/** Notes which archives were worked on, since the runner itself only knows jobs. */
function recordingHandlers(
  handlers: Readonly<Record<string, JobHandler>>,
  run: HandledArchives,
): Record<string, JobHandler> {
  return Object.fromEntries(
    Object.entries(handlers).map(([type, handler]): [string, JobHandler] => [
      type,
      async (payload) => {
        const { archiveId: id } = payload as { archiveId: string };
        try {
          await handler(payload);
          run.ids.push(id);
        } catch (error) {
          run.failures.push({ id, error: error instanceof Error ? error.message : String(error) });
          throw error;
        }
      },
    ]),
  );
}

/** Prints totals and failures. */
async function reportImports(session: Session, run: HandledArchives): Promise<void> {
  const { ctx, line } = session;
  const totals = { files: 0, assets: 0, animations: 0, ignored: 0, warnings: 0 };
  let imported = 0;
  let held = 0;
  for (const id of run.ids) {
    const report = await getArchiveReport(ctx, id);
    if (report === null) {
      held += 1;
      continue;
    }
    imported += 1;
    const { files, assets, animations, ignored, warnings } = JSON.parse(report) as ImportReport;
    totals.files += files;
    totals.assets += assets;
    totals.animations += animations;
    totals.ignored += ignored;
    totals.warnings += warnings.length;
  }
  line(
    `Archives → ${imported} imported, ${held} held as possible updates, ${run.failures.length} failed.`,
  );
  line(
    `Contents → ${totals.files} files, ${totals.assets} assets, ${totals.animations} animations, ${totals.ignored} ignored, ${totals.warnings} warnings.`,
  );
  const paths = new Map((await listArchives(ctx)).map((row) => [row.id, row.path]));
  listUnder(
    session,
    "Failed",
    run.failures.map(({ id, error }) => `${id} ${paths.get(id) ?? "unknown archive"} → ${error}`),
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
