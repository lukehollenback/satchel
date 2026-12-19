import { type ReactNode, useState } from "react";

import type { AssetDetailsView, EditAssetRequest } from "../../../src/api/contract.ts";
import { sendJson } from "../api.ts";
import { ItemNotices } from "../inbox/item-notice.tsx";
import { problemOf, useChange } from "../licenses/use-change.ts";
import { Notice } from "../notice.tsx";

export interface AssetNoticesProps {
  readonly asset: AssetDetailsView;
  /** Null while something else is done with the asset, which a change of its name would disturb. */
  readonly onRename: (() => void) | null;
}

/**
 * The notices of the asset, then those of its pack and its license (AC-U162). That nobody checked its
 * name is told only here, because a library that an agent described has one for each asset.
 */
export function AssetNotices({ asset, onRename }: AssetNoticesProps) {
  const { id, packId, isAgentNamed, notices } = asset;
  // Kept here, because the notice is gone once its name was accepted.
  const [told, setTold] = useState<string | null>(null);
  return (
    <>
      {/* Always there, so that a screen reader says what appears in it. */}
      <p role="status" className="told">
        {told}
      </p>
      <ItemNotices items={notices} on={{ type: "asset", id, packId }}>
        {isAgentNamed && <NameNotChecked asset={asset} onRename={onRename} tell={setTold} />}
      </ItemNotices>
    </>
  );
}

interface NameNotCheckedProps extends AssetNoticesProps {
  readonly tell: (text: string | null) => void;
}

/** A person keeps the name that an agent chose, or writes another one (AC-U94). */
function NameNotChecked({ asset, onRename, tell }: NameNotCheckedProps): ReactNode {
  const { id, name, editRevision: revision } = asset;
  const { make, isPending, error } = useChange<EditAssetRequest, unknown>({
    send: (request) => {
      tell(null);
      return sendJson("PATCH", `/assets/${id}`, request);
    },
    onSent: () => tell("The name was accepted."),
    onConflict: tell,
  });
  return (
    <Notice
      type="name-not-checked"
      problem={problemOf(error)}
      actions={
        onRename === null ? undefined : (
          <>
            <button
              type="button"
              className="act"
              // A button that is disabled loses the focus, and it may be needed again.
              aria-disabled={isPending}
              // An edit that names the present value accepts it (spec §3.1).
              onClick={() => make({ revision, fields: { name } })}
            >
              Accept
            </button>
            <button type="button" className="plain" onClick={onRename}>
              Rename
            </button>
          </>
        )
      }
    />
  );
}
