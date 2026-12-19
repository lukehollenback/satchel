import { type Context, IMPORTER, withActor } from "../../src/context.ts";
import { insertPackContents } from "../../src/query/assets.ts";
import {
  ensureLicense,
  type LicenseState,
  setAssetLicense,
  setPackLicense,
} from "../../src/query/licenses.ts";
import { assignPackGroup } from "../../src/query/pack-groups.ts";
import { createStagedPack, type PackStatus } from "../../src/query/packs.ts";
import { refreshPackSearch } from "../../src/query/search-index.ts";
import { replaceTags } from "../../src/query/tags.ts";
import type { AssetKind } from "../../src/rules/kinds.ts";
import { openTestLibrary } from "./library.ts";

export interface AssetSpec {
  readonly name: string;
  /** The first one is the primary file. */
  readonly paths?: readonly string[];
  readonly kind?: AssetKind;
  readonly status?: PackStatus;
  readonly tags?: readonly string[];
  readonly side?: number | null;
  readonly license?: LicenseState;
}

export interface PackSpec {
  readonly collection?: string;
  readonly vendor?: string;
  readonly tags?: readonly string[];
  readonly license?: LicenseState;
}

/** Adds a pack as an import would, so a person has decided about nothing in it yet. */
export async function addPack(
  person: Context,
  name: string,
  assets: readonly AssetSpec[],
  { collection, vendor, tags, license }: PackSpec = {},
): Promise<string> {
  const ctx = withActor(person, IMPORTER);
  const packId = await createStagedPack(ctx, name, `${name}-${ctx.newId()}`);
  const pathsOf = (asset: AssetSpec, index: number) => asset.paths ?? [`${index}/file.png`];
  await insertPackContents(
    ctx,
    packId,
    assets.map((asset, index) => ({
      name: asset.name,
      kind: asset.kind ?? "sprite",
      status: asset.status ?? "imported",
      primary: pathsOf(asset, index)[0] ?? "",
      members: pathsOf(asset, index).map((path) => ({ path, frameIndex: null, form: null })),
    })),
    assets.flatMap((asset, index) =>
      pathsOf(asset, index).map((path) => ({
        path,
        sha256: `sha of ${name}/${path}`,
        size: 1,
        mime: "application/octet-stream",
        width: asset.side === undefined ? 512 : asset.side,
        height: asset.side === undefined ? 512 : asset.side,
        durationMs: null,
        frameCount: null,
        references: [],
      })),
    ),
  );
  const rows = await ctx.db
    .selectFrom("assets")
    .select(["id", "name"])
    .where("pack_id", "=", packId)
    .orderBy("id")
    .execute();
  const { licenseId } = await ensureLicense(ctx, { name: "MIT License" });
  if (license) await setPackLicense(ctx, packId, licenseId, license);
  if (collection) await assignPackGroup(ctx, "collection", packId, collection);
  if (vendor) await assignPackGroup(ctx, "vendor", packId, vendor);
  const origin = { source: "importer", confidence: null } as const;
  if (tags) await replaceTags(ctx, "pack", [{ id: packId, tags, ...origin }]);
  for (const [index, asset] of assets.entries()) {
    const id = rows[index]?.id ?? "";
    if (asset.tags) await replaceTags(ctx, "asset", [{ id, tags: asset.tags, ...origin }]);
    if (asset.license) await setAssetLicense(ctx, id, licenseId, asset.license);
  }
  await refreshPackSearch(ctx, packId);
  return packId;
}

/** Runs with three packs of the same three assets. The id is that of the last one. */
export async function withThreePacks(
  run: (ctx: Context, packId: string) => Promise<void>,
): Promise<void> {
  const lib = await openTestLibrary();
  try {
    const assets = ["Wall 1", "Wall 2", "Wall 3"].map((name) => ({ name, tags: ["old"] }));
    for (const name of ["One", "Two"]) await addPack(lib.ctx, name, assets);
    await run(lib.ctx, await addPack(lib.ctx, "Three", assets));
  } finally {
    await lib.close();
  }
}
