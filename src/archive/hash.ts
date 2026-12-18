import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";

import { isArchiveLeftover, normalizeRelPath } from "../paths.ts";

/**
 * The sha256 of a file as lowercase hex, streamed so large files are never held in memory. An
 * aborted `signal` stops the read at once and rejects with its `AbortError`.
 */
export async function hashFile(path: string, signal?: AbortSignal): Promise<string> {
  return (await digestFile(path, signal)).sha256;
}

/**
 * A hash for a pack that arrived as a folder. It covers each regular file's relative path, size
 * and content, ordered by path, so the disk's listing order never matters. Leftovers are skipped,
 * because macOS adds them when someone only looks at a folder. Links and other special files are
 * skipped because `copyFolderPack` refuses them.
 */
export async function hashFolder(
  path: string,
  signal?: AbortSignal,
): Promise<{ sha256: string; size: number }> {
  const lines: string[] = [];
  let total = 0;
  for await (const file of walkRegularFiles(path, "")) {
    signal?.throwIfAborted();
    if (isArchiveLeftover(file)) continue;
    const { sha256, size } = await digestFile(join(path, file), signal);
    total += size;
    lines.push(`${normalizeRelPath(file)}\0${size}\0${sha256}\n`);
  }
  lines.sort();
  return { sha256: createHash("sha256").update(lines.join("")).digest("hex"), size: total };
}

/** The size is that of the bytes hashed, so the two agree even if the file is being changed. */
async function digestFile(
  path: string,
  signal?: AbortSignal,
): Promise<{ sha256: string; size: number }> {
  const hash = createHash("sha256");
  let size = 0;
  const stream = createReadStream(path, signal === undefined ? {} : { signal });
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    hash.update(chunk);
    size += chunk.length;
  }
  return { sha256: hash.digest("hex"), size };
}

async function* walkRegularFiles(root: string, relative: string): AsyncGenerator<string> {
  for (const entry of await readdir(join(root, relative), { withFileTypes: true })) {
    const child = relative === "" ? entry.name : `${relative}/${entry.name}`;
    if (entry.isDirectory()) yield* walkRegularFiles(root, child);
    else if (entry.isFile()) yield child;
  }
}
