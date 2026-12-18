import { auditStamp, type Context } from "../context.ts";
import type { ArchiveKind, SeenArchive } from "./archives.ts";

/**
 * A file or folder with the content of a recorded archive at another path, as it was when it was
 * last read. While it looks the same, a scan does not have to read it again (spec §5.1).
 */
export type ArchiveCopy = Omit<SeenArchive, "sidecarPath">;

export async function listCopies(ctx: Context): Promise<readonly ArchiveCopy[]> {
  const rows = await ctx.db
    .selectFrom("archive_copies")
    .select(["path", "kind", "sha256", "size", "file_count", "mtime_ms"])
    .execute();
  return rows.map((row) => ({
    path: row.path,
    kind: row.kind as ArchiveKind,
    sha256: row.sha256,
    size: row.size,
    fileCount: row.file_count,
    mtimeMs: row.mtime_ms,
  }));
}

/** Remembers a copy in place of whatever was remembered for its path. */
export async function rememberCopy(ctx: Context, copy: ArchiveCopy): Promise<void> {
  await forgetCopy(ctx, copy.path);
  await ctx.db
    .insertInto("archive_copies")
    .values({
      id: ctx.newId(),
      path: copy.path,
      kind: copy.kind,
      sha256: copy.sha256,
      size: copy.size,
      file_count: copy.fileCount,
      mtime_ms: copy.mtimeMs,
      ...auditStamp(ctx),
    })
    .execute();
}

/** Drops what was remembered for a path that now belongs to an archive of its own. */
export async function forgetCopy(ctx: Context, path: string): Promise<void> {
  await ctx.db.deleteFrom("archive_copies").where("path", "=", path).execute();
}
