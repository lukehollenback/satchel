import type { AssetDetailsView } from "../../../src/api/contract.ts";
import { ItemNotices } from "../inbox/item-notice.tsx";
import { Notice } from "../notice.tsx";

/**
 * The notices of the asset, then those of its pack and its license (AC-U162). That nobody checked its
 * name is told only here, because a library that an agent described has one for each asset.
 */
export function AssetNotices({ asset }: { readonly asset: AssetDetailsView }) {
  const { id, packId, isAgentNamed, notices } = asset;
  return (
    <ItemNotices items={notices} on={{ type: "asset", id, packId }}>
      {isAgentNamed && <Notice type="name-not-checked" />}
    </ItemNotices>
  );
}
