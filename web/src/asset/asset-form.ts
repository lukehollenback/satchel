import type { AssetDetailsView, EditAssetRequest } from "../../../src/api/contract.ts";

/** The fields of an asset that a person can edit (spec §3.1), as the form shows them. */
export interface AssetForm {
  readonly name: string;
  readonly kind: AssetDetailsView["kind"];
  /** Its own, without those of its pack. */
  readonly tags: readonly string[];
  readonly style: string;
  /** Empty for the license of the pack. */
  readonly licenseId: string;
  readonly description: string;
  readonly primaryFileId: string;
  /** Only a person ignores an asset. All other states come from what was done with it. */
  readonly state: "used" | "ignored";
}

export function formOf(asset: AssetDetailsView): AssetForm {
  const { name, kind, tags, style, license, hasOwnLicense, description, files, status } = asset;
  return {
    name,
    kind,
    tags: tags.filter(({ isFromPack }) => !isFromPack).map((tag) => tag.name),
    style: style ?? "",
    licenseId: (hasOwnLicense && license?.id) || "",
    description: description ?? "",
    primaryFileId: files.find(({ isPrimary }) => isPrimary)?.id ?? "",
    state: status === "ignored" ? "ignored" : "used",
  };
}

/** The fields to send for what was changed in the form. */
export function fieldsToSend(changed: Partial<AssetForm>): EditAssetRequest["fields"] {
  const { licenseId, state, tags, ...others } = changed;
  return {
    ...others,
    ...(tags === undefined ? {} : { tags: [...tags] }),
    ...(licenseId === undefined ? {} : { licenseId: licenseId || null }),
    ...(state === undefined ? {} : { isIgnored: state === "ignored" }),
  };
}
