import type { Dirent } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";

import { isNotFound } from "../library-files.ts";

/** Where a preview lies. One folder for all would hold hundreds of thousands of files. */
export function previewPath(cacheDir: string, key: string): string {
  return join(cacheDir, key.slice(0, 2), `${key}.webp`);
}

/** Where a preview is written before it gets its final name. The id is a ULID. */
export function draftPath(path: string, id: string): string {
  return `${path}.${id}.tmp`;
}

const FOLDER = /^[0-9a-f]{2}$/;
const DRAFT = /^[0-9a-f]{64}\.webp\.([0-9A-HJKMNP-TV-Z]{26})\.tmp$/;

/**
 * Removes the drafts that a stop in the middle of writing left. Those with an id after `before` are
 * being written now. Nothing else in the folder is touched.
 */
export async function removeDrafts(cacheDir: string, before: string): Promise<void> {
  for (const folder of await list(cacheDir)) {
    if (!folder.isDirectory() || !FOLDER.test(folder.name)) continue;
    for (const file of await list(join(cacheDir, folder.name))) {
      const [, id] = DRAFT.exec(file.name) ?? [];
      if (id === undefined || id >= before || !file.isFile()) continue;
      await rm(join(cacheDir, folder.name, file.name), { force: true });
    }
  }
}

async function list(folder: string): Promise<readonly Dirent[]> {
  try {
    return await readdir(folder, { withFileTypes: true });
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
}
