import assert from "node:assert/strict";
import { cp, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { createBackupHandlers } from "../../src/backup/jobs.ts";
import { type ForetoldRestore, foretellRestore, requestRestore } from "../../src/backup/restore.ts";
import { listFailedRestores } from "../../src/query/activity.ts";
import {
  EXPORT_JOB,
  readExport,
  requestExport,
  type SidecarExport,
} from "../../src/query/sidecar-exports.ts";
import { writeZip, type ZipEntries } from "./archives.ts";
import { deferred } from "./deferred.ts";
import { type FsHook, withFsHook } from "./fs-hook.ts";
import {
  type ImportLibrary,
  leaveKilled,
  packRows,
  runJobs,
  scanAndImport,
  withImportLibrary,
} from "./importing.ts";
import { writeSidecar } from "./sidecars.ts";

const SUFFIX = ".satchel.json";

export async function exportAll(
  lib: ImportLibrary,
  packIds?: readonly string[],
): Promise<SidecarExport> {
  await requestExport(lib.ctx, packIds);
  await runJobs(lib);
  return (await readExport(lib.ctx)) ?? assert.fail("There was no export.");
}

/**
 * Runs the export that was asked for, in a process that ends right before the disk change that
 * `fails` names. False when there was none, so that it was done.
 */
export async function exportUntil(
  lib: ImportLibrary,
  fails: (call: string, path: string) => boolean,
  { hasLinks = true }: { readonly hasLinks?: boolean } = {},
): Promise<boolean> {
  const died = deferred();
  const never = new Promise<never>(() => {});
  const hook: FsHook = {
    before: async (call, path) => {
      if (fails(call, path)) {
        died.resolve();
        await never;
      }
      if (call === "link" && !hasLinks) await refuseLink();
    },
  };
  const isKilled = await withFsHook(hook, async () => {
    const running = createBackupHandlers(lib.ctx, lib.config)[EXPORT_JOB];
    const row = await lib.ctx.db
      .selectFrom("sidecar_exports")
      .selectAll()
      .executeTakeFirstOrThrow();
    const done = running({ exportId: row.id, part: row.part }, { attempts: 1 });
    return Promise.race([died.promise.then(() => true), done.then(() => false)]);
  });
  await leaveKilled(lib, EXPORT_JOB, 1);
  return isKilled;
}

/** What a disk without hard links answers. */
export async function refuseLink(): Promise<never> {
  throw Object.assign(new Error("No links."), { code: "ENOTSUP" });
}

/** Copies the archives and the sidecars beside them, which is what a backup of them is. */
export async function copyDownloads(from: ImportLibrary, to: ImportLibrary): Promise<void> {
  await cp(from.config.downloadsDir, to.config.downloadsDir, { recursive: true });
}

/** The text of each sidecar, by its path. */
export async function readSidecars({ config }: ImportLibrary): Promise<Record<string, string>> {
  const names = (await readdir(config.downloadsDir, { recursive: true }))
    .filter((name) => name.endsWith(SUFFIX))
    .sort();
  const texts: Record<string, string> = {};
  for (const name of names) {
    texts[name] = await readFile(join(config.downloadsDir, name), "utf8");
  }
  return texts;
}

/** What a page has to send back to restore what it showed. */
export const shown = ({ packId, sidecar, revision, problem }: ForetoldRestore) => {
  assert.equal(problem, null);
  return { packId, sidecar: sidecar ?? "", revision: revision ?? "" };
};

/** Shows what would change in every pack, then restores all of them with one request. */
export async function restoreAll(lib: ImportLibrary): Promise<readonly ForetoldRestore[]> {
  const foretold: ForetoldRestore[] = [];
  for (const { id } of await packRows(lib.ctx)) {
    foretold.push(await foretellRestore(lib.ctx, lib.config, id));
  }
  const requested = await requestRestore(lib.ctx, lib.config, foretold.map(shown));
  assert.deepEqual(requested, { queued: foretold.length, changed: [] });
  await runJobs(lib);
  const failed = await lib.ctx.db
    .selectFrom("jobs")
    .select("error")
    .where("state", "=", "failed")
    .execute();
  assert.deepEqual(failed, []);
  return foretold;
}

/** An archive with the sidecar beside it. */
export interface Sent {
  readonly files: ZipEntries;
  readonly sidecar?: Parameters<typeof writeSidecar>[2];
}

/** Imports archives by their names, and gives the ids of their packs in the same order. */
export async function withSent(
  sent: Readonly<Record<string, Sent>>,
  run: (lib: ImportLibrary, ids: readonly string[]) => Promise<void>,
): Promise<void> {
  await withImportLibrary(async (lib) => {
    for (const [name, { files, sidecar }] of Object.entries(sent)) {
      await writeZip(await lib.inDownloads(`${name}.zip`), files);
      if (sidecar) await writeSidecar(lib, `${name}.zip`, sidecar);
    }
    await scanAndImport(lib);
    const rows = await lib.ctx.db.selectFrom("archives").select(["path", "pack_id"]).execute();
    const ids = new Map(rows.map((row) => [row.path, row.pack_id]));
    await run(
      lib,
      Object.keys(sent).map((name) => ids.get(`${name}.zip`) ?? assert.fail(name)),
    );
  });
}

export const foretell = ({ ctx, config }: ImportLibrary, packId: string) =>
  foretellRestore(ctx, config, packId);

/** Restores packs as they were shown, and fails when any is not restored. */
export async function restoreShown(
  lib: ImportLibrary,
  ...foretold: readonly ForetoldRestore[]
): Promise<void> {
  const answer = await requestRestore(lib.ctx, lib.config, foretold.map(shown));
  assert.deepEqual(answer, { queued: foretold.length, changed: [] });
  await runJobs(lib);
  assert.deepEqual(await listFailedRestores(lib.ctx, 10), []);
}
