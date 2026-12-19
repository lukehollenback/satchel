import {
  cutShort,
  describeContents,
  describeHeld,
  listUnder,
  type PrintLine,
  printSidecarReports,
  printUnusedFiles,
  printWaitingSidecars,
  readReport,
  UNREADABLE_TITLE,
} from "./command-output.ts";
import type { Config } from "./config.ts";
import type { Context } from "./context.ts";
import { countWarnings } from "./import/pack-findings.ts";
import { lookAtDownloads } from "./import/scan.ts";
import {
  type ArchiveRow,
  type ArchiveState,
  countArchivesByState,
  getImportTarget,
  listArchives,
} from "./query/archives.ts";
import { countDuplicateFiles } from "./query/assets.ts";
import { countPacksByStatus, listPackNames } from "./query/packs.ts";
import type { Discovery } from "./rules/find-packs.ts";

export interface StatusSession {
  /** Null before anything was imported. It can only read, since `status` takes no lock. */
  readonly ctx: Context | null;
  readonly config: Config;
  readonly line: PrintLine;
}

/** Shows the whole library and what `downloads/` holds that is not imported (spec §2). */
export async function statusCommand({ ctx, config, line }: StatusSession): Promise<number> {
  if (ctx === null) {
    line("Nothing has been imported yet.");
    await printDownloads(config, line, []);
    return 0;
  }
  const archives = await countArchivesByState(ctx);
  const packs = await countPacksByStatus(ctx);
  line(`Archives → ${joinCounts(archives.map((row) => [row.state, row.count]))}`);
  line(`Packs → ${joinCounts(packs.map((row) => [row.status, row.count]))}`);
  line(`Duplicate files → ${await countDuplicateFiles(ctx)}`);
  const rows = await listArchives(ctx);
  const inState = (state: ArchiveState): ArchiveRow[] => rows.filter((row) => row.state === state);
  listUnder(line, "Held as possible updates", await describeHeld(ctx, inState("held")));
  listUnder(
    line,
    "Ignored",
    inState("ignored").map((row) => `${row.id} ${row.path}`),
  );
  listUnder(
    line,
    "Failed",
    inState("failed").map((row) => `${row.id} ${row.path} → ${row.error}`),
  );
  printWaitingSidecars(line, rows);
  await printDownloads(config, line, rows);
  return 0;
}

/** Shows one archive, with everything that its import found. */
export async function archiveStatusCommand(
  { ctx, line }: StatusSession,
  id: string,
): Promise<number> {
  if (ctx === null) throw new Error(`The archive "${id}" does not exist.`);
  const archive = await getImportTarget(ctx, id);
  const isImported = archive.state === "imported";
  line(`Archive → ${id}`);
  line(`Path → ${archive.path}`);
  line(`State → ${archive.state}`);
  if (archive.error !== null) line(`Reason → ${archive.error}`);
  // Before its import, a pack has no folder that a person could look into.
  line(`Pack → "${archive.packName}"${isImported ? ` in ${archive.rootPath}` : ""}`);
  if (archive.possible_update_of !== null) {
    const names = await listPackNames(ctx, [archive.possible_update_of]);
    line(`May update → "${names.get(archive.possible_update_of)}"`);
  }
  printWaitingSidecars(line, [archive]);
  const report = await readReport(ctx, id);
  if (report === null) return 0;
  const { warnings } = report;
  const total = countWarnings(report);
  line(describeContents({ ...report, warnings: total }));
  listUnder(
    line,
    "Warnings",
    cutShort(warnings, warnings.length, " warnings were left out.", total),
  );
  const sidecars = new Map(report.sidecar ? [[id, report.sidecar]] : []);
  printSidecarReports(line, sidecars, () => archive.path, Number.POSITIVE_INFINITY);
  return 0;
}

/** Looks into `downloads/` now. When that fails, what the database knows is still worth showing. */
async function printDownloads(
  config: Config,
  line: PrintLine,
  rows: readonly ArchiveRow[],
): Promise<void> {
  let found: Discovery;
  try {
    found = await lookAtDownloads(config, rows);
  } catch (error) {
    line(error instanceof Error ? error.message : String(error));
    return;
  }
  listUnder(line, UNREADABLE_TITLE, found.unreadable);
  printUnusedFiles(line, found);
}

function joinCounts(counts: readonly (readonly [string, number])[]): string {
  return counts.map(([name, count]) => `${name} ${count}`).join(", ") || "none";
}
