import assert from "node:assert/strict";
import { cp, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { type ForetoldRestore, foretellRestore, requestRestore } from "../../src/backup/restore.ts";
import { readExport, requestExport, type SidecarExport } from "../../src/query/sidecar-exports.ts";
import { type ImportLibrary, packRows, runJobs } from "./importing.ts";

const SUFFIX = ".satchel.json";

export async function exportAll(
  lib: ImportLibrary,
  packIds?: readonly string[],
): Promise<SidecarExport> {
  await requestExport(lib.ctx, packIds);
  await runJobs(lib);
  return (await readExport(lib.ctx)) ?? assert.fail("There was no export.");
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
