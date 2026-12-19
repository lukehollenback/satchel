import { mkdir, readdir, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";

import { type BackupOptions, createBackupHandlers } from "../../src/backup/jobs.ts";
import type { Config } from "../../src/config.ts";
import type { Context } from "../../src/context.ts";
import { createImportHandlers } from "../../src/import/import-archive.ts";
import { type ScanResult, scanDownloads } from "../../src/import/scan.ts";
import { JobRunner } from "../../src/jobs/job-runner.ts";
import { createLicenseCopyHandler, PAGES_ASIDE } from "../../src/licenses/copy-job.ts";
import type { PageReader } from "../../src/licenses/read-page.ts";
import { LICENSE_COPY_JOB } from "../../src/query/license-copy-jobs.ts";
import { openTestLibrary } from "./library.ts";
import { withSlashes } from "./workspace.ts";

export interface ImportLibrary {
  readonly ctx: Context;
  readonly config: Config;
  /** An absolute path inside `downloads/`, whose parent folder is created. */
  readonly inDownloads: (path: string) => Promise<string>;
  readonly inLibrary: (path: string) => string;
}

export interface OpenImportLibrary extends ImportLibrary {
  readonly close: () => Promise<void>;
}

/**
 * A test library with an empty `downloads/`. The caller closes it, in `t.after()` when the test
 * must clean up after a timeout too.
 */
export async function openImportLibrary(
  overrides: Partial<Config> = {},
): Promise<OpenImportLibrary> {
  const lib = await openTestLibrary();
  const config = { ...lib.config, ...overrides };
  await mkdir(config.downloadsDir, { recursive: true });
  return {
    ctx: lib.ctx,
    config,
    inDownloads: async (path) => {
      const full = join(config.downloadsDir, path);
      await mkdir(dirname(full), { recursive: true });
      return full;
    },
    inLibrary: (path) => join(config.libraryRoot, path),
    close: lib.close,
  };
}

/** A test library with an empty `downloads/`, removed when `run` ends. */
export async function withImportLibrary(
  run: (lib: ImportLibrary) => Promise<void>,
  overrides: Partial<Config> = {},
): Promise<void> {
  const lib = await openImportLibrary(overrides);
  try {
    await run(lib);
  } finally {
    await lib.close();
  }
}

/** Lets an import look at an unusable sidecar a second time without waiting for it. */
export const NO_PAUSE = { pause: async (): Promise<void> => {} };

type Importing = Pick<ImportLibrary, "ctx" | "config">;

export function scan({ ctx, config }: Importing, settleMs = 0): Promise<ScanResult> {
  return scanDownloads(ctx, config, { settleMs });
}

/**
 * Runs every queued job. A failed import fails only its own job. Without a reader no page may be
 * read, as with `LICENSE_FETCH=false`.
 */
export async function runJobs(
  { ctx, config }: Importing,
  readPage: PageReader | null = null,
  backup: BackupOptions = {},
): Promise<void> {
  const runner = new JobRunner({
    ctx,
    handlers: {
      ...createImportHandlers(ctx, { ...config, licenseFetch: readPage !== null }, NO_PAUSE),
      ...createBackupHandlers(ctx, config, backup),
      [LICENSE_COPY_JOB]: createLicenseCopyHandler(ctx, readPage),
    },
    aside: PAGES_ASIDE,
    concurrency: config.jobConcurrency,
    onFatal: (error) => {
      throw error;
    },
  });
  await runner.start();
  await runner.idle();
  await runner.stop();
}

/**
 * Leaves the jobs of a type as a process that was killed leaves them: running, and started that
 * many times. Only jobs that are not finished change.
 */
export async function leaveKilled({ ctx }: Importing, type: string, starts: number): Promise<void> {
  await ctx.db
    .updateTable("jobs")
    .set({ state: "running", attempts: starts })
    .where("type", "=", type)
    .where("state", "in", ["queued", "running"])
    .execute();
}

export async function scanAndImport(
  lib: Importing,
  readPage: PageReader | null = null,
): Promise<ScanResult> {
  const result = await scan(lib);
  await runJobs(lib, readPage);
  return result;
}

export function archiveRows(ctx: Context) {
  return ctx.db.selectFrom("archives").selectAll().orderBy("path").orderBy("id").execute();
}

export function packRows(ctx: Context) {
  return ctx.db.selectFrom("packs").selectAll().orderBy("name").orderBy("root_path").execute();
}

export function fileRows(ctx: Context) {
  return ctx.db.selectFrom("files").selectAll().orderBy("rel_path").execute();
}

export function assetRows(ctx: Context) {
  return ctx.db.selectFrom("assets").selectAll().orderBy("name").execute();
}

/** Every file under a folder as sorted `/` paths, or an empty list when it does not exist. */
export async function filesUnder(folder: string): Promise<string[]> {
  try {
    const entries = await readdir(folder, { recursive: true, withFileTypes: true });
    return entries
      .filter((entry) => !entry.isDirectory())
      .map((entry) => withSlashes(relative(folder, join(entry.parentPath, entry.name))))
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export async function writeTree(root: string, files: Record<string, string | Buffer>) {
  for (const [path, data] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), data);
  }
}
