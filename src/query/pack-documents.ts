import type { Context } from "../context.ts";
import { isReadme } from "../rules/documents.ts";
import { compareText } from "../rules/path-parts.ts";
import { inChunks } from "./chunks.ts";

/** A file of a pack that a person reads before they confirm its license. */
export interface PackDocument {
  readonly fileId: string;
  /** Relative to the pack. */
  readonly path: string;
  readonly size: number;
  readonly kind: "license" | "readme";
}

export interface PackDocuments {
  /** The license files first, each kind by path. */
  readonly documents: readonly PackDocument[];
  /** How many there are besides those. */
  readonly moreDocuments: number;
}

export const NO_DOCUMENTS: PackDocuments = { documents: [], moreDocuments: 0 };

/** An archive can name every file it has a license. */
const MAX_DOCUMENTS = 50;

/**
 * The license files and readmes of each pack (spec §11). A file that names a web address counts as
 * a readme whatever it is called, because it can be all that speaks for a license. A pack that is
 * not in the answer has none.
 */
export async function listPackDocuments(
  ctx: Context,
  packIds: readonly string[],
): Promise<ReadonlyMap<string, PackDocuments>> {
  const result = new Map<string, PackDocuments>();
  for (const chunk of inChunks(packIds)) {
    const found = new Map<string, { readonly packId: string; readonly document: PackDocument }>();
    const evidence = await ctx.db
      .selectFrom("license_evidence")
      .innerJoin("files", "files.id", "license_evidence.file_id")
      .select(["files.id as fileId", "files.pack_id as packId", "files.rel_path as path"])
      .select(["files.size", "license_evidence.kind"])
      .where("license_evidence.pack_id", "in", chunk)
      .execute();
    // Files of both kinds are license files.
    evidence.sort((a, b) => compareText(a.kind, b.kind));
    for (const { packId, kind, ...file } of evidence) {
      if (found.has(file.fileId)) continue;
      const document = { ...file, kind: kind === "license_file" ? "license" : "readme" } as const;
      found.set(file.fileId, { packId, document });
    }
    // The pattern only finds what may be one, from an index and without reading the rows.
    const named = await ctx.db
      .selectFrom("files")
      .select(["id as fileId", "pack_id as packId", "rel_path as path", "size"])
      .where("pack_id", "in", chunk)
      .where("rel_path", "like", "%read%me%")
      .execute();
    for (const { packId, ...file } of named) {
      if (found.has(file.fileId) || !isReadme(file.path)) continue;
      found.set(file.fileId, { packId, document: { ...file, kind: "readme" } });
    }
    for (const [packId, rows] of Map.groupBy(found.values(), (row) => row.packId)) {
      const documents = rows
        .map((row) => row.document)
        .sort((a, b) => compareText(a.kind, b.kind) || compareText(a.path, b.path));
      const shown = documents.slice(0, MAX_DOCUMENTS);
      result.set(packId, {
        documents: shown,
        moreDocuments: documents.length - shown.length,
      });
    }
  }
  return result;
}
