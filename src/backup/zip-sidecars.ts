import { Readable } from "node:stream";

import yazl from "yazl";

import type { Context } from "../context.ts";
import { FileChangedError, openLibraryFile } from "../previews/read-file.ts";
import { listSidecarPaths } from "../query/sidecars.ts";
import { MAX_SIDECAR_BYTES } from "../sidecar/sidecar-file.ts";

/**
 * The sidecars that are beside their archives now as one ZIP, or null when there is none (spec §6.5).
 * Each is read only when its turn comes. When one goes away in between, the stream fails, because a
 * backup that lacks something must not look whole.
 */
export async function zipSidecars(ctx: Context, downloadsDir: string): Promise<Readable | null> {
  const zip = new yazl.ZipFile();
  const output = Readable.from(zip.outputStream);
  zip.on("error", (error: Error) => output.destroy(error));
  let count = 0;
  for (const path of await listSidecarPaths(ctx)) {
    const mtime = await findSidecar(downloadsDir, path);
    if (mtime === null) continue;
    count += 1;
    zip.addReadStreamLazy(path, { mtime }, (take) => {
      readSidecar(downloadsDir, path).then(
        (bytes) => take(null, Readable.from([bytes])),
        (error: Error) => output.destroy(error),
      );
    });
  }
  if (count === 0) return null;
  zip.end();
  return output;
}

/** When it was written, or null when it is gone or is none that Satchel could read. */
async function findSidecar(downloadsDir: string, path: string): Promise<Date | null> {
  try {
    const { handle, size, mtimeMs } = await openLibraryFile(downloadsDir, path);
    await handle.close();
    return size > MAX_SIDECAR_BYTES ? null : new Date(mtimeMs);
  } catch (error) {
    if (error instanceof FileChangedError) return null;
    throw error;
  }
}

async function readSidecar(downloadsDir: string, path: string): Promise<Buffer> {
  const { handle } = await openLibraryFile(downloadsDir, path);
  try {
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}
