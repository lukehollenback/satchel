import { sql } from "kysely";

import { auditStamp, type Context, touchStamp } from "../context.ts";
import { inTransaction } from "../db/database.ts";
import { inChunks } from "./chunks.ts";
import { recordProvenance } from "./fields.ts";

export interface NewFile {
  readonly path: string;
  readonly sha256: string;
  readonly size: number;
  readonly mime: string;
  readonly width: number | null;
  readonly height: number | null;
  readonly durationMs: number | null;
  readonly frameCount: number | null;
  /** Files of the pack that a model names. */
  readonly references: readonly string[];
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
  const assetIds = await insertAssets(ctx, packId, assets, fileIds);
  const places = new Map(
    assets.flatMap((asset, index) =>
      asset.members.map(
        (member) => [member.path, { ...member, assetId: assetIds[index] ?? null }] as const,
      ),
    ),
  );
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
            texture_refs: toTextureRefs(file, fileIds),
            ...stamp,
          };
        }),
      )
      .execute();
  }
  return fileIds;
}

/** Writes assets with the provenance of their first values, and returns their ids in order. */
export async function insertAssets(
  ctx: Context,
  packId: string,
  assets: readonly NewAsset[],
  fileIds: ReadonlyMap<string, string>,
): Promise<readonly string[]> {
  const stamp = auditStamp(ctx);
  const rows = assets.map(({ name, kind, status, primary }) => ({
    id: ctx.newId(),
    pack_id: packId,
    name,
    kind,
    status,
    primary_file_id: known(fileIds, primary),
    ...stamp,
  }));
  for (const chunk of inChunks(rows)) {
    await ctx.db.insertInto("assets").values(chunk).execute();
  }
  const ids = rows.map((row) => row.id);
  await recordProvenance(ctx, "asset", ids, FIRST_FIELDS);
  return ids;
}

/** Only files of the pack are kept, so a hostile model cannot fill the database with names. */
function toTextureRefs(file: NewFile, fileIds: ReadonlyMap<string, string>): string | null {
  const found = new Set(file.references.filter((path) => fileIds.has(path)));
  return found.size === 0 ? null : JSON.stringify([...found]);
}

/** A path that is absent would mean the plan and the files disagree, which is a bug. */
function known<T>(map: ReadonlyMap<string, T>, path: string): T {
  const value = map.get(path);
  if (value === undefined) throw new Error(`The file "${path}" is missing from the import plan.`);
  return value;
}

export interface NewEvidence {
  readonly kind: "license_file" | "url";
  /** Null for the address that a sidecar gives for the license of the pack. */
  readonly fileId: string | null;
  readonly url: string | null;
  /** For a license file → whether it holds one web address and nothing else (spec §7). */
  readonly isAddressOnly?: boolean;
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
        chunk.map(({ kind, fileId, url, isAddressOnly = false }) => ({
          id: ctx.newId(),
          pack_id: packId,
          kind,
          file_id: fileId,
          url,
          is_address_only: isAddressOnly ? 1 : 0,
          ...stamp,
        })),
      )
      .execute();
  }
}

/** Keeps the address that a sidecar gives for the pack's license, instead of an earlier one. */
export async function setSidecarEvidence(ctx: Context, packId: string, url: string): Promise<void> {
  const current = await ctx.db
    .selectFrom("license_evidence")
    .select("url")
    .where("pack_id", "=", packId)
    .where("file_id", "is", null)
    .executeTakeFirst();
  if (current?.url === url) return;
  await ctx.db
    .deleteFrom("license_evidence")
    .where("pack_id", "=", packId)
    .where("file_id", "is", null)
    .execute();
  await insertEvidence(ctx, packId, [{ kind: "url", fileId: null, url }]);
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

/** Flags files of a pack that left the disk, and clears the flag on those that came back (AC-D2). */
export async function recordFilePresence(
  ctx: Context,
  packId: string,
  { gone, returned }: { readonly gone: readonly string[]; readonly returned: readonly string[] },
): Promise<void> {
  if (gone.length + returned.length === 0) return;
  await inTransaction(ctx, async (tx) => {
    await setFilesMissing(tx, gone, true);
    await setFilesMissing(tx, returned, false);
    await tx.events.record(tx, {
      type: "pack.files_changed",
      entity: "pack",
      entityId: packId,
      payload: { missing: gone.length, returned: returned.length },
    });
  });
}

async function setFilesMissing(
  ctx: Context,
  ids: readonly string[],
  isMissing: boolean,
): Promise<void> {
  const stamp = touchStamp(ctx);
  for (const chunk of inChunks(ids)) {
    await ctx.db
      .updateTable("files")
      .set({ missing: isMissing ? 1 : 0, gone_at: isMissing ? stamp.updated_at : null, ...stamp })
      .where("id", "in", chunk)
      .execute();
  }
}

export interface AssetCounts {
  /** Assets that can be searched. Those that are not assets count as `ignored`. */
  readonly assets: number;
  readonly animations: number;
  readonly ignored: number;
}

export async function countPackAssets(ctx: Context, packId: string): Promise<AssetCounts> {
  const rows = await ctx.db
    .selectFrom("assets")
    .select((eb) => ["status", "kind", eb.fn.countAll<number>().as("count")])
    .where("pack_id", "=", packId)
    .groupBy(["status", "kind"])
    .execute();
  const total = (list: typeof rows): number => list.reduce((sum, row) => sum + row.count, 0);
  const searchable = rows.filter((row) => row.status !== "ignored");
  return {
    assets: total(searchable),
    animations: total(searchable.filter((row) => row.kind === "animation")),
    ignored: total(rows) - total(searchable),
  };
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
