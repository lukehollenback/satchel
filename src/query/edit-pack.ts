import { assertHuman, type Context } from "../context.ts";
import { inTransaction } from "../db/database.ts";
import { checkLicense } from "./edit-asset.ts";
import { editRevisionOf, loadPackForm, type PackForm } from "./edit-forms.ts";
import {
  acceptSame,
  areSameTags,
  assertNoProblems,
  assertSeen,
  checkTags,
  describeEdit,
  findChanges,
  isSameName,
  pickColumns,
} from "./edits.ts";
import { recordProvenance, storeFields } from "./fields.ts";
import { assertImported, describeAddressProblem } from "./license-admin.ts";
import { enqueueNewLicenseCopies, type PageReading } from "./license-copy-jobs.ts";
import { setPackLicense } from "./licenses.ts";
import { hasAssets, setPackAside, takePackBack } from "./pack-aside.ts";
import { assignPackGroup, PACK_GROUP_KINDS } from "./pack-groups.ts";
import { refreshAssetSearch, refreshStates } from "./search-index.ts";
import { editTags } from "./tags.ts";

/** Changes to the form of a pack, as a person saw it. */
export interface PackEdit {
  readonly packId: string;
  /** The `editRevision` of the pack that was shown. */
  readonly revision: string;
  /** Only what changes, and what the person accepts as it is. */
  readonly fields: { readonly [K in keyof PackForm]?: PackForm[K] | undefined };
}

const COLUMNS = {
  name: "name",
  description: "description",
  sourceUrl: "source_url",
  version: "version",
} as const;

/** What the assets of a pack are found by, apart from what they have themselves. */
const SEARCHED = ["name", ...PACK_GROUP_KINDS, "tags"] as const;

/**
 * Writes what a person changed or accepted about a pack, and nothing else (spec §3.1). It can queue
 * a visit to the page of a license, so the caller must wake the runner afterwards.
 */
export async function editPack(
  ctx: Context,
  { packId: id, revision, fields }: PackEdit,
  reading: PageReading,
): Promise<string> {
  assertHuman(ctx, "edit a pack");
  return inTransaction(ctx, async (tx) => {
    const form = await loadPackForm(tx, id);
    assertSeen(`The pack "${form.name}"`, editRevisionOf(form), revision);
    const changes = findPackChanges(form, fields);
    const { tags, licenseId, isIgnored } = fields;
    assertNoProblems(await findProblems(tx, id, { form, fields }));

    const accepted = await acceptSame(tx, "pack", id, fields, changes);
    if (changes.size + accepted.length === 0) return id;
    const columns = pickColumns(changes, COLUMNS);
    if (Object.keys(columns).length > 0) await storeFields(tx, "pack", id, columns);
    for (const kind of PACK_GROUP_KINDS) {
      const groupName = fields[kind];
      if (!changes.has(kind) || groupName === undefined) continue;
      await assignPackGroup(tx, kind, id, groupName);
      await recordProvenance(tx, "pack", [id], [kind]);
    }
    if (changes.has("tags") && tags) await editTags(tx, "pack", id, tags);
    if (changes.has("licenseId") && licenseId !== undefined) {
      await assertImported(tx, [id]);
      await setPackLicense(tx, id, licenseId, licenseId === null ? "unknown" : "proposed");
      await recordProvenance(tx, "pack", [id], ["license"]);
      if (licenseId !== null) await enqueueNewLicenseCopies(tx, { licenseId }, reading);
    }
    if (changes.has("isIgnored")) await (isIgnored ? setPackAside : takePackBack)(tx, id);
    if (SEARCHED.some((field) => changes.has(field))) await refreshAssetSearch(tx, id);
    else if (changes.size > 0) await refreshStates(tx, [id]);
    await tx.events.record(tx, {
      type: "pack.edited",
      entity: "pack",
      entityId: id,
      payload: describeEdit(changes, accepted),
    });
    return id;
  });
}

const findPackChanges = (form: PackForm, fields: PackEdit["fields"]) =>
  findChanges(form, fields, { tags: areSameTags, collection: isSameName, vendor: isSameName });

/** What is wrong with these values of a pack as it is now, by the name of the field (AC-D17). */
export async function checkPackFields(
  ctx: Context,
  packId: string,
  fields: PackEdit["fields"],
): Promise<Readonly<Record<string, string>>> {
  return findProblems(ctx, packId, { form: await loadPackForm(ctx, packId), fields });
}

async function findProblems(
  ctx: Context,
  packId: string,
  { form, fields }: { readonly form: PackForm; readonly fields: PackEdit["fields"] },
): Promise<Readonly<Record<string, string>>> {
  const changes = findPackChanges(form, fields);
  const urlProblem = changes.has("sourceUrl") ? describeAddressProblem(fields.sourceUrl) : null;
  return {
    ...checkTags(fields.tags, form.tags),
    ...(urlProblem === null ? {} : { sourceUrl: urlProblem }),
    ...(changes.has("licenseId") ? await checkLicense(ctx, fields.licenseId) : {}),
    ...(changes.has("isIgnored") && !(await hasAssets(ctx, packId))
      ? { isIgnored: "This pack has no assets yet, so there is nothing to set aside." }
      : {}),
  };
}
