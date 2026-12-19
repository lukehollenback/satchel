import { sql } from "kysely";

import type { Context } from "../context.ts";
import type { AssetKind } from "../rules/kinds.ts";
import type { BlockReason } from "../rules/policy.ts";
import { choosePreviewFile, isPixelArt } from "../rules/previews.ts";
import { inChunks } from "./chunks.ts";
import { selectCopyMark, toCopyMark } from "./copy-mark.ts";
import type { Notices } from "./inbox.ts";
import type { LicenseState } from "./licenses.ts";
import type { OpenPolicy } from "./policy-judge.ts";

export interface AssetCard {
  readonly id: string;
  readonly packId: string;
  readonly name: string;
  readonly kind: AssetKind;
  /** The primary file, relative to the pack. */
  readonly path: string;
  /** The size of the primary file, or else of the file that the preview is made from. */
  readonly width: number | null;
  readonly height: number | null;
  readonly isPixelArt: boolean;
  /**
   * Another one when the picture is another one, or null when no file can give one. It is the
   * sha256 of the file that the preview is made from. After a split or a merge it also has the time
   * of the last change, because the same first frame can then stand for other frames (AC-Q17).
   */
  readonly previewKey: string | null;
  /** That of the license that applies, the asset's own or its pack's. */
  readonly licenseState: LicenseState;
  /** Whether that license has a saved copy of its text, or null without a license. */
  readonly hasLicenseCopy: boolean | null;
  /** What keeps it from passing the policy that was asked for. Null when none was. */
  readonly blockedBy: readonly BlockReason[] | null;
  /** True when an agent chose the name and no person has accepted it. */
  readonly isAgentNamed: boolean;
  /** Whether the asset itself has a notice (spec §11.1), because one of its files is gone. */
  readonly hasNotice: boolean;
}

/** Loads what a card shows, in the given order. An asset that is gone by now is left out. */
export async function loadCards(
  ctx: Context,
  assets: readonly { readonly id: string }[],
  { hasMissingFiles }: Pick<Notices, "hasMissingFiles">,
  policy: OpenPolicy | null = null,
): Promise<readonly AssetCard[]> {
  const cards = new Map<string, AssetCard>();
  for (const chunk of inChunks(assets)) {
    for (const card of await loadChunk(
      ctx,
      chunk.map((asset) => asset.id),
      policy,
    )) {
      // A dismissal of the notice is about the whole pack.
      const hasNotice = card.hasNotice && hasMissingFiles(card.packId);
      cards.set(card.id, { ...card, hasNotice });
    }
  }
  return assets.flatMap(({ id }) => cards.get(id) ?? []);
}

/** The index holds only the files that are gone, and an animation can have thousands of others. */
const IS_FILE_MISSING = sql<number>`(assets.status <> 'ignored' AND EXISTS (
  SELECT 1 FROM files AS gone INDEXED BY files_missing
  WHERE gone.missing = 1 AND gone.pack_id = assets.pack_id AND gone.asset_id = assets.id
))`;

async function loadChunk(
  ctx: Context,
  ids: readonly string[],
  policy: OpenPolicy | null,
): Promise<readonly AssetCard[]> {
  const rows = await ctx.db
    .selectFrom("assets")
    .innerJoin("asset_search", "asset_search.asset_id", "assets.id")
    .innerJoin("files", "files.id", "assets.primary_file_id")
    .leftJoin("provenance", (join) =>
      join
        .onRef("provenance.entity_id", "=", "assets.id")
        .on("provenance.entity", "=", "asset")
        .on("provenance.field", "=", "name"),
    )
    .select([
      "assets.id",
      "assets.pack_id as packId",
      "assets.name",
      "assets.kind",
      "assets.style",
      "asset_search.license_id as licenseId",
      "asset_search.license_state as licenseState",
      "asset_search.has_preview",
      "assets.grouped_by",
      "assets.updated_at",
      "files.rel_path as path",
      "files.sha256",
      "files.width",
      "files.height",
      "provenance.source",
      "provenance.accepted_at",
      selectCopyMark(sql.ref("asset_search.license_id")).as("copyMark"),
      IS_FILE_MISSING.as("isFileMissing"),
    ])
    .where("assets.id", "in", ids)
    .execute();
  const tags = await loadTags(ctx, ids);
  // Most assets are shown by their primary file. An animation can have thousands of others, so
  // they are read only where they are needed.
  const isOwnPreview = (row: { readonly path: string }): boolean =>
    choosePreviewFile([{ path: row.path, isPrimary: true }]) !== null;
  const others = await loadOtherPreviews(
    ctx,
    rows.filter((row) => row.has_preview === 1 && !isOwnPreview(row)).map((row) => row.id),
  );
  return rows.map((row) => {
    const preview = isOwnPreview(row) ? row : (others.get(row.id) ?? null);
    const { width, height } = row.width === null && preview ? preview : row;
    const { path } = preview ?? row;
    const own = tags.get(row.id) ?? [];
    return {
      id: row.id,
      packId: row.packId,
      name: row.name,
      kind: row.kind as AssetKind,
      path: row.path,
      width,
      height,
      isPixelArt: isPixelArt({ width, height, style: row.style, tags: own, path }),
      previewKey: preview && toPreviewKey(preview.sha256, row),
      licenseState: row.licenseState as LicenseState,
      hasLicenseCopy: toCopyMark(row.copyMark),
      blockedBy: policy === null ? null : policy.judge.judge(row.licenseId, row.licenseState),
      isAgentNamed: row.source === "agent" && row.accepted_at === null,
      hasNotice: row.isFileMissing === 1,
    };
  });
}

function toPreviewKey(
  sha256: string,
  asset: { readonly grouped_by: string | null; readonly updated_at: string },
): string {
  return asset.grouped_by === null ? sha256 : `${sha256} ${asset.updated_at}`;
}

/** The names of the tags of each asset and of its pack. */
export async function loadTags(
  ctx: Context,
  ids: readonly string[],
): Promise<ReadonlyMap<string, readonly string[]>> {
  const own = ctx.db
    .selectFrom("asset_tags")
    .innerJoin("tags", "tags.id", "asset_tags.tag_id")
    .select(["asset_tags.asset_id as id", "tags.name"])
    .where("asset_tags.asset_id", "in", ids);
  const inherited = ctx.db
    .selectFrom("assets")
    .innerJoin("pack_tags", "pack_tags.pack_id", "assets.pack_id")
    .innerJoin("tags", "tags.id", "pack_tags.tag_id")
    .select(["assets.id", "tags.name"])
    .where("assets.id", "in", ids);
  const rows = await own.unionAll(inherited).execute();
  return new Map(
    [...Map.groupBy(rows, (row) => row.id)].map(([id, tags]) => [id, tags.map((tag) => tag.name)]),
  );
}

interface PreviewFile {
  readonly path: string;
  readonly sha256: string;
  readonly width: number | null;
  readonly height: number | null;
}

async function loadOtherPreviews(
  ctx: Context,
  ids: readonly string[],
): Promise<ReadonlyMap<string, PreviewFile>> {
  if (ids.length === 0) return new Map();
  const rows = await ctx.db
    .selectFrom("files")
    .select(["asset_id", "rel_path as path", "sha256", "width", "height"])
    .where("asset_id", "in", ids)
    .execute();
  const previews = new Map<string, PreviewFile>();
  for (const [id, files] of Map.groupBy(rows, (row) => row.asset_id)) {
    // Their primary files are known to give none.
    const preview = choosePreviewFile(files.map((file) => ({ ...file, isPrimary: false })));
    if (id !== null && preview) previews.set(id, preview);
  }
  return previews;
}
