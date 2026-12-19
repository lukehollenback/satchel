import type { Context } from "./context.ts";
import { formatCount } from "./format.ts";
import type { ImportReport } from "./import/import-archive.ts";
import { type ArchiveRow, getArchiveReport } from "./query/archives.ts";
import type { MissingCopy } from "./query/license-copy-jobs.ts";
import { listPackNames } from "./query/packs.ts";
import type { SidecarExport } from "./query/sidecar-exports.ts";
import type { Discovery } from "./rules/find-packs.ts";
import type { SidecarReport } from "./sidecar/apply.ts";

/** Prints one line. Whoever makes it also makes the text safe to print. */
export type PrintLine = (text: string) => void;

export function listUnder(line: PrintLine, title: string, items: readonly string[]): void {
  if (items.length === 0) return;
  line(`${title}:`);
  for (const item of items) line(`  ${item}`);
}

/** The first items, and then how many more there are. `total` counts those not in `items` too. */
export function cutShort(
  items: readonly string[],
  limit: number,
  hint = "",
  total = items.length,
): readonly string[] {
  if (total <= limit) return items;
  return [...items.slice(0, limit), `${total - limit} more${hint}`];
}

/** The license, where its text should be, and why Satchel does not have it. */
export function describeMissingCopy({
  name,
  url,
  reason,
}: Pick<MissingCopy, "name" | "url" | "reason">): string {
  return [name, url ?? "no web address is known", reason].filter(Boolean).join(" → ");
}

/** What the import of an archive found, or null when it was not imported. */
export async function readReport(ctx: Context, id: string): Promise<ImportReport | null> {
  const text = await getArchiveReport(ctx, id);
  if (text === null) return null;
  const report = JSON.parse(text) as ImportReport;
  // A report that was stored before this number existed does not have it.
  return { ...report, omittedWarnings: report.omittedWarnings ?? 0 };
}

/** The command that shows everything about an archive. */
export function statusHint(id: string): string {
  return `, see satchel status ${id}`;
}

export interface Contents {
  readonly files: number;
  readonly assets: number;
  readonly animations: number;
  readonly ignored: number;
  readonly warnings: number;
}

export function describeContents(contents: Contents): string {
  const { files, assets, animations, ignored, warnings } = contents;
  return `Contents → ${files} files, ${assets} assets, ${animations} animations, ${ignored} ignored, ${warnings} warnings.`;
}

/** Names each archive with the pack that it may be an update of, and how much of it is the same. */
export async function describeHeld(
  ctx: Context,
  rows: readonly ArchiveRow[],
): Promise<readonly string[]> {
  const ids = rows.flatMap((row) => row.possible_update_of ?? []);
  const names = await listPackNames(ctx, ids);
  return rows.map((row) => {
    const name = names.get(row.possible_update_of ?? "");
    const { held_same_files: same, held_files: files } = row;
    // An archive that an older version held has no numbers.
    const overlap = files === null ? "" : `, ${same} of ${files} files are the same`;
    return `${row.id} ${row.path}${name === undefined ? "" : ` → may update "${name}"${overlap}`}`;
  });
}

/**
 * Prints what applied sidecars did, and every path and term that a person may want to fix. Each
 * list shows at most `limit` items for one archive.
 */
export function printSidecarReports(
  line: PrintLine,
  reports: ReadonlyMap<string, SidecarReport>,
  pathOf: (id: string) => string,
  limit: number,
): void {
  if (reports.size === 0) return;
  const all = [...reports.values()];
  const matched = all.reduce((sum, report) => sum + report.matchedEntries, 0);
  const ignored = all.reduce((sum, report) => sum + report.ignoredEntries.length, 0);
  line(`Sidecars → ${reports.size} applied, ${matched} entries matched, ${ignored} ignored.`);
  const listPaths = (title: string, pick: (report: SidecarReport) => readonly string[]): void =>
    listUnder(
      line,
      title,
      [...reports].flatMap(([id, report]) =>
        cutShort(pick(report), limit).map((item) => `${pathOf(id)} → ${item}`),
      ),
    );
  listPaths("Sidecar paths without a file in the pack", (report) => report.unmatchedPaths);
  listPaths("Sidecar paths that could be more than one file", (report) => report.ambiguousPaths);
  listPaths("Sidecar warnings", (report) => report.warnings);
  // Many sidecars can name the same license, and one mention of each difference is enough.
  const conflicts = new Set(all.flatMap((report) => report.licenseConflicts));
  listUnder(line, "License terms that were not changed", [...conflicts]);
}

/** What an export of sidecars did. Those that were left out are listed apart. */
export function describeExport(done: SidecarExport): string {
  const { written, unchanged, leftOut, moreLeftOut, originals } = done;
  return `Export → ${written} written, ${unchanged} unchanged, ${leftOut.length + moreLeftOut} left out, ${formatCount(originals, "original")} kept.`;
}

/** Lists the sidecars that wait for a person. */
export function printWaitingSidecars(line: PrintLine, rows: readonly ArchiveRow[]): void {
  listUnder(
    line,
    "Sidecars that changed, waiting for apply-sidecar",
    rows.filter((row) => row.sidecar_pending === 1).map((row) => `${row.id} ${row.path}`),
  );
  listUnder(
    line,
    "Sidecars that could not be used",
    rows
      .filter((row) => row.sidecar_error !== null)
      .map((row) => `${row.id} ${row.path} → ${row.sidecar_error}`),
  );
}

export const UNREADABLE_TITLE = "Skipped, could not be read in downloads";
const LOOSE_TITLE = "Loose files, not imported";
const WAITING_TITLE = "Sidecars that wait for their archive";

/** Lists the files in `downloads/` that no pack uses. */
export function printUnusedFiles(
  line: PrintLine,
  found: Pick<Discovery, "looseFiles" | "waitingSidecars">,
): void {
  listUnder(line, LOOSE_TITLE, found.looseFiles);
  listUnder(line, WAITING_TITLE, found.waitingSidecars);
}
