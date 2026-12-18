import { sql } from "kysely";

import { auditStamp, type Context, touchStamp } from "../context.ts";
import { inChunks } from "./chunks.ts";

export interface NewFile {
  readonly path: string;
  readonly sha256: string;
  readonly size: number;
  readonly mime: string;
  readonly width: number | null;
  readonly height: number | null;
  readonly durationMs: number | null;
  readonly frameCount: number | null;
}

export interface NewAsset {
  readonly name: string;
  readonly kind: string;
  readonly status: string;
  readonly primary: string;
  readonly members: readonly {
    readonly path: string;
    readonly frameIndex: number | null;
    readonly form: string | null;
  }[];
}

/** Where an asset's first values come from, each recorded as provenance. */
const FIRST_FIELDS = ["name", "kind", "status"] as const;

/**
 * Writes a pack's assets, files and provenance in bulk, and returns the file ids by path. Every
 * file must belong to exactly one asset. Run it in a transaction: it is one part of an import.
 */
export async function insertPackContents(
  ctx: Context,
  packId: string,
  assets: readonly NewAsset[],
  files: readonly NewFile[],
): Promise<ReadonlyMap<string, string>> {
  const stamp = auditStamp(ctx);
  const fileIds = new Map(files.map((file) => [file.path, ctx.newId()]));
  const placed = assets.map((asset) => ({ ...asset, id: ctx.newId() }));
  const places = new Map(
    placed.flatMap((asset) =>
      asset.members.map((member) => [member.path, { ...member, assetId: asset.id }] as const),
    ),
  );

  for (const chunk of inChunks(placed)) {
    await ctx.db
      .insertInto("assets")
      .values(
        chunk.map(({ id, name, kind, status, primary }) => ({
          id,
          pack_id: packId,
          name,
          kind,
          status,
          primary_file_id: known(fileIds, primary),
          ...stamp,
        })),
      )
      .execute();
  }
  for (const chunk of inChunks(files)) {
    await ctx.db
      .insertInto("files")
      .values(
        chunk.map((file) => {
          const place = known(places, file.path);
          return {
            id: known(fileIds, file.path),
            pack_id: packId,
            asset_id: place.assetId,
            rel_path: file.path,
            sha256: file.sha256,
            size: file.size,
            mime: file.mime,
            width: file.width,
            height: file.height,
            duration_ms: file.durationMs,
            frame_count: file.frameCount,
            frame_index: place.frameIndex,
            form: place.form,
            ...stamp,
          };
        }),
      )
      .execute();
  }
  for (const chunk of inChunks(placed)) {
    await ctx.db
      .insertInto("provenance")
      .values(
        chunk.flatMap(({ id }) =>
          FIRST_FIELDS.map((field) => ({
            id: ctx.newId(),
            entity: "asset",
            entity_id: id,
            field,
            source: ctx.actor.source,
            actor: ctx.actor.name,
            set_at: stamp.created_at,
            ...stamp,
          })),
        ),
      )
      .execute();
  }
  return fileIds;
}

/** A path that is absent would mean the plan and the files disagree, which is a bug. */
function known<T>(map: ReadonlyMap<string, T>, path: string): T {
  const value = map.get(path);
  if (value === undefined) throw new Error(`The file "${path}" is missing from the import plan.`);
  return value;
}

export interface NewEvidence {
  readonly kind: "license_file" | "url";
  readonly fileId: string;
  readonly url: string | null;
}

/** Stores what may prove a pack's source or license. It never sets a license (spec §5.3). */
export async function insertEvidence(
  ctx: Context,
  packId: string,
  evidence: readonly NewEvidence[],
): Promise<void> {
  const stamp = auditStamp(ctx);
  for (const chunk of inChunks(evidence)) {
    await ctx.db
      .insertInto("license_evidence")
      .values(
        chunk.map(({ kind, fileId, url }) => ({
          id: ctx.newId(),
          pack_id: packId,
          kind,
          file_id: fileId,
          url,
          ...stamp,
        })),
      )
      .execute();
  }
}

export interface FilePresence {
  readonly id: string;
  readonly path: string;
  readonly missing: number;
}

export function listFilePresence(ctx: Context, packId: string): Promise<FilePresence[]> {
  return ctx.db
    .selectFrom("files")
    .select(["id", "rel_path as path", "missing"])
    .where("pack_id", "=", packId)
    .execute();
}

/** Flags files that left the disk, or clears the flag on files that came back (AC-D2). */
export async function setFilesMissing(
  ctx: Context,
  ids: readonly string[],
  isMissing: boolean,
): Promise<void> {
  for (const chunk of inChunks(ids)) {
    await ctx.db
      .updateTable("files")
      .set({ missing: isMissing ? 1 : 0, ...touchStamp(ctx) })
      .where("id", "in", chunk)
      .execute();
  }
}

/** How many files share their content with a file in another pack (AC-D3). */
export async function countDuplicateFiles(ctx: Context): Promise<number> {
  const result = await sql<{ total: number }>`
    SELECT coalesce(sum(copies), 0) AS total FROM (
      SELECT count(*) AS copies FROM files GROUP BY sha256 HAVING count(DISTINCT pack_id) > 1
    )
  `.execute(ctx.db);
  return result.rows[0]?.total ?? 0;
}
