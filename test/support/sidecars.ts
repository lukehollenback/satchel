import { writeFile } from "node:fs/promises";

import type { ImportLibrary } from "./importing.ts";

type Json = Record<string, unknown>;

/** The smallest valid sidecar, with whatever a test adds to its pack and its top level. */
export function sidecarJson(pack: Json = {}, assets: readonly Json[] = [], extra: Json = {}): Json {
  return {
    format: "satchel-sidecar",
    version: 1,
    archive: { name: "pack.zip" },
    pack: { name: "Forest Tiles", ...pack },
    assets,
    ...extra,
  };
}

/** Puts a sidecar beside an archive in `downloads/`. Text is written as it is. */
export async function writeSidecar(
  lib: Pick<ImportLibrary, "inDownloads">,
  archivePath: string,
  content: Json | string,
): Promise<string> {
  const path = await lib.inDownloads(`${archivePath}.satchel.json`);
  await writeFile(path, typeof content === "string" ? content : JSON.stringify(content));
  return path;
}
