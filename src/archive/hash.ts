import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";

import { normalizeRelPath } from "../paths.ts";

/** The sha256 of a file as lowercase hex, streamed so large files are never held in memory. */
export async function hashFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/**
 * A hash for a pack that arrived as a folder. It covers each regular file's relative path, size
 * and content, ordered by path, so the disk's listing order never matters. Links and other
 * special files are skipped because `copyFolderPack` refuses them.
 */
export async function hashFolder(path: string): Promise<{ sha256: string; size: number }> {
  const lines: string[] = [];
  let size = 0;
  for await (const file of walkRegularFiles(path, "")) {
    const fileSize = (await stat(join(path, file))).size;
    size += fileSize;
    lines.push(`${normalizeRelPath(file)}\0${fileSize}\0${await hashFile(join(path, file))}\n`);
  }
  lines.sort();
  return { sha256: createHash("sha256").update(lines.join("")).digest("hex"), size };
}

async function* walkRegularFiles(root: string, relative: string): AsyncGenerator<string> {
  for (const entry of await readdir(join(root, relative), { withFileTypes: true })) {
    const child = relative === "" ? entry.name : `${relative}/${entry.name}`;
    if (entry.isDirectory()) yield* walkRegularFiles(root, child);
    else if (entry.isFile()) yield child;
  }
}
