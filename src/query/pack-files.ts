import type { Context } from "../context.ts";
import { toSafeRelPath } from "../paths.ts";
import { NotFoundError } from "./errors.ts";

/** Where a file of a pack is, and what the import took it for. */
export interface StoredFile {
  readonly id: string;
  /** Relative to the library, starting with the folder of its pack. */
  readonly path: string;
  /** From its extension. Its content can be anything. */
  readonly mime: string | null;
}

export async function getFile(ctx: Context, id: string): Promise<StoredFile> {
  const row = await selectFiles(ctx).where("files.id", "=", id).executeTakeFirst();
  if (!row) throw new NotFoundError("file", id);
  return toStoredFile(row);
}

/**
 * Finds a file by its path in a pack, which is how a glTF model names its textures. The import made
 * the names of the files safe, so the path only matches after the same change.
 */
export async function findFileByPath(
  ctx: Context,
  packId: string,
  path: string,
): Promise<StoredFile> {
  const row = await selectFiles(ctx)
    .where("files.pack_id", "=", packId)
    .where("files.rel_path", "=", toSafeRelPath(path))
    .executeTakeFirst();
  if (!row) throw new NotFoundError("file", path);
  return toStoredFile(row);
}

function selectFiles({ db }: Context) {
  return db
    .selectFrom("files")
    .innerJoin("packs", "packs.id", "files.pack_id")
    .select(["files.id", "files.mime", "files.rel_path", "packs.root_path"]);
}

function toStoredFile(row: {
  readonly id: string;
  readonly mime: string | null;
  readonly rel_path: string;
  readonly root_path: string;
}): StoredFile {
  return { id: row.id, path: `${row.root_path}/${row.rel_path}`, mime: row.mime };
}
