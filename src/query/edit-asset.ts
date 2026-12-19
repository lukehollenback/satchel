import { assertHuman, type Context } from "../context.ts";
import { inTransaction } from "../db/database.ts";
import { type AssetForm, editRevisionOf, loadAssetForm } from "./edit-forms.ts";
import {
  acceptSame,
  areSameTags,
  assertNoProblems,
  assertSeen,
  checkTags,
  describeEdit,
  findChanges,
  pickColumns,
} from "./edits.ts";
import { dropProvenance, recordProvenance, storeFields } from "./fields.ts";
import { assertImported } from "./license-admin.ts";
import { enqueueNewLicenseCopies, type PageReading } from "./license-copy-jobs.ts";
import { listLicenseNames, setAssetLicense } from "./licenses.ts";
import { refreshPackStatus } from "./packs.ts";
import { setAssetStatus, setPrimaryFile } from "./regroup.ts";
import { refreshAssetSearch } from "./search-index.ts";
import { editTags } from "./tags.ts";

/** Changes to the form of an asset, as a person saw it. */
export interface AssetEdit {
  readonly assetId: string;
  /** The `editRevision` of the asset that was shown. */
  readonly revision: string;
  /** Only what changes, and what the person accepts as it is. */
  readonly fields: { readonly [K in keyof AssetForm]?: AssetForm[K] | undefined };
}

const COLUMNS = { name: "name", kind: "kind", description: "description", style: "style" } as const;

/**
 * Writes what a person changed or accepted about an asset, and nothing else (spec §3.1). It can
 * queue a visit to the page of a license, so the caller must wake the runner afterwards.
 */
export async function editAsset(
  ctx: Context,
  { assetId: id, revision, fields }: AssetEdit,
  reading: PageReading,
): Promise<string> {
  assertHuman(ctx, "edit an asset");
  return inTransaction(ctx, async (tx) => {
    const { packId, form } = await loadAssetForm(tx, id);
    assertSeen(`The asset "${form.name}"`, editRevisionOf(form), revision);
    const changes = findChanges(form, fields, { tags: areSameTags });
    const { tags, licenseId, primaryFileId, isIgnored } = fields;
    assertNoProblems(await findProblems(tx, id, { form, fields }));

    const accepted = await acceptSame(tx, "asset", id, fields, changes);
    if (changes.size + accepted.length === 0) return id;
    const columns = pickColumns(changes, COLUMNS);
    if (Object.keys(columns).length > 0) await storeFields(tx, "asset", id, columns);
    if (changes.has("tags") && tags) await editTags(tx, "asset", id, tags);
    if (changes.has("primaryFileId") && primaryFileId) {
      await setPrimaryFile(tx, id, primaryFileId);
      await recordProvenance(tx, "asset", [id], ["primary_file"]);
    }
    if (changes.has("licenseId") && licenseId !== undefined) {
      await assertImported(tx, [packId]);
      // A confirmation was about the other license (AC-D15).
      await setAssetLicense(tx, id, licenseId, licenseId === null ? null : "proposed");
      await recordProvenance(tx, "asset", [id], ["license"]);
      if (licenseId !== null) await enqueueNewLicenseCopies(tx, { licenseId }, reading);
    }
    if (changes.has("isIgnored")) {
      await setAssetStatus(tx, [id], isIgnored ? "ignored" : "imported");
      const packStatus = await refreshPackStatus(tx, packId);
      // It is not set aside as a whole any more, so sidecars may say something about it again.
      if (packStatus !== "ignored") await dropProvenance(tx, "pack", packId, "status");
    }
    if (changes.size > 0) await refreshAssetSearch(tx, packId, [id]);
    await tx.events.record(tx, {
      type: "asset.edited",
      entity: "asset",
      entityId: id,
      payload: describeEdit(changes, accepted),
    });
    return id;
  });
}

/** What is wrong with these values of an asset as it is now, by the name of the field (AC-D17). */
export async function checkAssetFields(
  ctx: Context,
  assetId: string,
  fields: AssetEdit["fields"],
): Promise<Readonly<Record<string, string>>> {
  const { form } = await loadAssetForm(ctx, assetId);
  return findProblems(ctx, assetId, { form, fields });
}

async function findProblems(
  ctx: Context,
  assetId: string,
  { form, fields }: { readonly form: AssetForm; readonly fields: AssetEdit["fields"] },
): Promise<Readonly<Record<string, string>>> {
  const changes = findChanges(form, fields);
  const { tags, licenseId, primaryFileId } = fields;
  return {
    ...checkTags(tags, form.tags),
    ...(changes.has("licenseId") ? await checkLicense(ctx, licenseId) : {}),
    ...(changes.has("primaryFileId") ? await checkMainFile(ctx, assetId, primaryFileId) : {}),
  };
}

/** What is wrong with a license that an asset or a pack should get, by the name of the field. */
export async function checkLicense(
  ctx: Context,
  licenseId: string | null | undefined,
): Promise<Readonly<Record<string, string>>> {
  if (!licenseId || (await listLicenseNames(ctx, [licenseId])).size > 0) return {};
  return { licenseId: "This license does not exist any more." };
}

async function checkMainFile(
  { db }: Context,
  assetId: string,
  fileId: string | null | undefined,
): Promise<Readonly<Record<string, string>>> {
  const file = db.selectFrom("files").select("id").where("asset_id", "=", assetId);
  if (await file.where("id", "=", fileId ?? "").executeTakeFirst()) return {};
  return { primaryFileId: "This file is not a part of the asset." };
}
