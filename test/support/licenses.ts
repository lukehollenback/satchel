import { createHash } from "node:crypto";

import { auditStamp, type Context, IMPORTER, withActor } from "../../src/context.ts";
import { insertPackContents } from "../../src/query/assets.ts";
import { recordProvenance } from "../../src/query/fields.ts";
import { type LicenseState, setAssetLicense, setPackLicense } from "../../src/query/licenses.ts";
import { createStagedPack } from "../../src/query/packs.ts";
import { refreshPackSearch } from "../../src/query/search-index.ts";

export async function licenseIdOf({ db }: Context, slug: string): Promise<string> {
  const row = await db
    .selectFrom("licenses")
    .select("id")
    .where("slug", "=", slug)
    .executeTakeFirstOrThrow();
  return row.id;
}

/** A pack with one asset for each name, as an import without a sidecar leaves it. */
export async function addPack(
  ctx: Context,
  name: string,
  assets: readonly string[] = ["Oak"],
): Promise<string> {
  const importer = withActor(ctx, IMPORTER);
  const packId = await createStagedPack(importer, name, name);
  const paths = assets.map((asset) => `${name}/${asset}.png`);
  await insertPackContents(
    importer,
    packId,
    assets.map((asset, index) => {
      const path = paths[index] ?? "";
      const members = [{ path, frameIndex: null, form: null }];
      return { name: asset, kind: "sprite", status: "imported", primary: path, members };
    }),
    paths.map((path) => ({
      path,
      sha256: sha256(path),
      size: path.length,
      mime: "image/png",
      width: 8,
      height: 8,
      durationMs: null,
      frameCount: null,
      references: [],
    })),
  );
  await refreshPackSearch(importer, packId);
  return packId;
}

const AGENT = { source: "agent", name: "indexer" } as const;

/** Gives a pack, or some of its assets, a license as a sidecar of an agent does. */
export async function propose(
  ctx: Context,
  packId: string,
  licenseId: string,
  assets: readonly string[] | "pack" = "pack",
  state: LicenseState = "proposed",
): Promise<void> {
  const agent = withActor(ctx, AGENT);
  if (assets === "pack") {
    await setPackLicense(agent, packId, licenseId, state);
    await recordProvenance(agent, "pack", [packId], ["license"]);
  } else {
    for (const { id } of await assetsNamed(ctx, packId, assets)) {
      await setAssetLicense(agent, id, licenseId, state);
      await recordProvenance(agent, "asset", [id], ["license"]);
    }
  }
  await refreshPackSearch(agent, packId);
}

function assetsNamed({ db }: Context, packId: string, names: readonly string[]) {
  return db
    .selectFrom("assets")
    .select("id")
    .where("pack_id", "=", packId)
    .where("name", "in", names)
    .execute();
}

export interface TestCopy {
  readonly text: string;
  readonly takenAt: string;
  readonly source?: "pack_file" | "web_page" | "person" | "sidecar";
  readonly url?: string;
  readonly fileId?: string;
}

/** Stores a saved copy of a license's text, and returns its id. */
export async function insertCopy(
  ctx: Context,
  licenseId: string,
  { text, takenAt, source = "person", url, fileId }: TestCopy,
): Promise<string> {
  const id = ctx.newId();
  await ctx.db
    .insertInto("license_copies")
    .values({
      id,
      license_id: licenseId,
      source,
      url: url ?? null,
      file_id: fileId ?? null,
      sha256: sha256(text),
      media_type: "text/plain",
      text,
      taken_at: takenAt,
      taken_by: "human:earlier",
      ...auditStamp(ctx),
    })
    .execute();
  return id;
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
