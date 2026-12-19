import { createHash } from "node:crypto";

import { auditStamp, type Context, IMPORTER, withActor } from "../../src/context.ts";
import { insertPackContents } from "../../src/query/assets.ts";
import { recordProvenance } from "../../src/query/fields.ts";
import {
  confirmLicense,
  getLicense,
  type LicenseConfirmation,
  type LicenseTermChanges,
} from "../../src/query/license-admin.ts";
import { editLicense } from "../../src/query/license-edit.ts";
import { type LicenseState, setAssetLicense, setPackLicense } from "../../src/query/licenses.ts";
import { createStagedPack, refreshPackStatus } from "../../src/query/packs.ts";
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
  await refreshPackStatus(importer, packId);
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

/** What a page sends that shows the license now, when a person selects these packs on it. */
export async function shownNow(
  ctx: Context,
  licenseId: string,
  packIds: readonly string[],
): Promise<LicenseConfirmation> {
  const { revision, uses } = await getLicense(ctx, licenseId);
  const packs = packIds.map((packId) => {
    const use = uses.find((candidate) => candidate.packId === packId);
    if (!use) throw new Error(`The pack "${packId}" is not shown with the license.`);
    return { packId, revision: use.revision };
  });
  return { licenseId, revision, packs };
}

/** Confirms a license for packs right after the page was opened. */
export async function confirmShown(
  ctx: Context,
  licenseId: string,
  packIds: readonly string[],
): Promise<{ readonly confirmed: number }> {
  return confirmLicense(ctx, await shownNow(ctx, licenseId, packIds));
}

/** For what can queue a visit to a page. Nothing is read without a runner. */
export const PAGES_ALLOWED = { licenseFetch: true };

/** Saves terms of a license right after the page was opened. */
export async function editShown(
  ctx: Context,
  licenseId: string,
  terms: LicenseTermChanges,
): Promise<string> {
  const { editRevision: revision } = await getLicense(ctx, licenseId);
  return editLicense(ctx, { licenseId, revision, terms }, PAGES_ALLOWED);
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
