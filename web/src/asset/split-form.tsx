import { useQuery } from "@tanstack/react-query";
import { useId } from "react";

import type {
  AssetDetailsView,
  ForetellSplitRequest,
  Remaining,
  Split,
  SplitAssetRequest,
} from "../../../src/api/contract.ts";
import { sendJson } from "../api.ts";
import { Name } from "../inbox/item-frame.tsx";
import { isToldAbove } from "../page.tsx";
import { formatCount } from "../words.ts";
import { useFirstFiles } from "./asset-files.tsx";
import { FormFrame, type RegroupFormProps } from "./regroup.tsx";
import { changeSplit, type SplitDraft } from "./regroup-draft.ts";
import { Renamed } from "./regrouped.tsx";
import { useRegroup } from "./use-regroup.ts";

const MAX_NAME = 300;
/** Nothing can be sent meanwhile, so a server that hangs must not keep the form for ever. */
const FORETOLD_LIMIT_MS = 20_000;

/** Makes a new asset of some files of this one. */
export function SplitForm({ asset, draft, onDone, onCancel }: RegroupFormProps<SplitDraft>) {
  const id = useId();
  const { name, isSending, problem } = draft;
  const chosen = new Set(draft.fileIds);
  const { shown, more } = useFirstFiles(asset.files);
  // One that was chosen may have gone to another asset in the meantime.
  const fileIds = asset.files.filter((file) => chosen.has(file.id)).map((file) => file.id);
  const left = asset.files.length - fileIds.length;
  const make = useRegroup<SplitAssetRequest>({
    assetId: asset.id,
    send: async (request) => {
      const path = `/assets/${asset.id}/split`;
      const { id: partId, remaining } = await sendJson<Split>("POST", path, request);
      const part = { id: partId, name: request.name };
      return { type: "split", asset, goneIds: [], files: request.fileIds.length, part, remaining };
    },
    shownIds: [asset.id],
    onDone,
  });
  const canSplit = fileIds.length > 0 && left > 0;
  const { data: remaining, error, isFetching } = useForetold(asset, fileIds, canSplit);
  const choose = (fileId: string, isChosen: boolean): void => {
    const others = draft.fileIds.filter((other) => other !== fileId);
    changeSplit(asset.id, { fileIds: isChosen ? [...others, fileId] : others });
  };
  return (
    <FormFrame
      title="Split Asset"
      action="Split Asset"
      canSend={canSplit}
      isForetelling={isFetching}
      isPending={isSending}
      problem={problem}
      onSend={() => make({ revision: asset.revision, fileIds, name: name.trim() })}
      onCancel={onCancel}
    >
      <fieldset>
        <legend>Files</legend>
        <ul className="choices">
          {shown.map((file) => (
            <li key={file.id}>
              <label>
                <input
                  type="checkbox"
                  checked={chosen.has(file.id)}
                  onChange={({ target }) => choose(file.id, target.checked)}
                />
                <bdi>{file.path}</bdi>
              </label>
            </li>
          ))}
        </ul>
        {more}
      </fieldset>
      <label htmlFor={id}>Name of the New Asset</label>
      <input
        id={id}
        required
        maxLength={MAX_NAME}
        dir="auto"
        value={name}
        onChange={({ target }) => changeSplit(asset.id, { name: target.value })}
      />
      <div className="foretold">
        {fileIds.length === 0 ? (
          <p>Choose the files that go into the new asset.</p>
        ) : left === 0 ? (
          <p>Leave at least one file in this asset.</p>
        ) : (
          <p>
            {formatCount(fileIds.length, "file")} {fileIds.length === 1 ? "goes" : "go"} into the
            new asset, and {formatCount(left, "file")} {left === 1 ? "stays" : "stay"} in{" "}
            <Name>{asset.name}</Name>.
          </p>
        )}
        {remaining && <Renamed asset={asset} remaining={remaining} />}
        {error !== null && !isToldAbove(error) && <p className="no">{error.message}</p>}
        <p>Both keep the description, tags, status and license.</p>
      </div>
    </FormFrame>
  );
}

/** Asks the server what the asset that stays would be, because only it has the rules (AC-U142). */
function useForetold(asset: AssetDetailsView, fileIds: readonly string[], isNeeded: boolean) {
  const request: ForetellSplitRequest = { revision: asset.revision, fileIds: [...fileIds] };
  const path = `/assets/${asset.id}/split/foretold`;
  return useQuery({
    queryKey: [path, request],
    queryFn: ({ signal }) =>
      sendJson<Remaining>("POST", path, request, { signal, limitMs: FORETOLD_LIMIT_MS }),
    enabled: isNeeded,
    // The revision is another one after every change.
    meta: { isFixed: true },
    gcTime: 0,
  });
}
