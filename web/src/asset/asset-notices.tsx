import type { AssetDetailsView } from "../../../src/api/contract.ts";
import { ItemNotices } from "../inbox/item-notice.tsx";
import { Notice } from "../notice.tsx";

export interface AssetNoticesProps {
  readonly asset: AssetDetailsView;
  /** Null while something else is done with the asset. */
  readonly onRename: (() => void) | null;
}

/**
 * The notices of the asset, then those of its pack and its license (AC-U162). That nobody checked its
 * name is told only here, because a library that an agent described has one for each asset.
 */
export function AssetNotices({ asset, onRename }: AssetNoticesProps) {
  const { id, packId, isAgentNamed, notices } = asset;
  return (
    <ItemNotices items={notices} on={{ type: "asset", id, packId }}>
      {isAgentNamed && (
        <Notice
          type="name-not-checked"
          actions={
            onRename !== null && (
              <button type="button" className="act" onClick={onRename}>
                Rename
              </button>
            )
          }
        />
      )}
    </ItemNotices>
  );
}
