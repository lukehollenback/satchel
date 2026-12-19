import type { AssetDetailsView } from "../../../src/api/contract.ts";
import { type CommonForm, stateOf } from "../common-form.ts";

/** The fields of an asset that a person can edit (spec §3.1), as the form shows them. */
export interface AssetForm extends CommonForm {
  readonly name: string;
  readonly kind: AssetDetailsView["kind"];
  /** Its own, without those of its pack. */
  readonly tags: readonly string[];
  readonly style: string;
  /** Empty for the license of the pack. */
  readonly licenseId: string;
  readonly description: string;
  readonly primaryFileId: string;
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
    state: stateOf(status),
  };
}
