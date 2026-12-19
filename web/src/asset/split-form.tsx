import { useId, useState } from "react";

import type { Created, SplitAssetRequest } from "../../../src/api/contract.ts";
import { sendJson } from "../api.ts";
import { Name } from "../inbox/item-frame.tsx";
import { formatCount } from "../words.ts";
import { useFirstFiles } from "./asset-files.tsx";
import { FormFrame, type RegroupFormProps } from "./regroup.tsx";
import { useRegroup } from "./use-regroup.ts";

const MAX_NAME = 300;

/** Makes a new asset of some files of this one. */
export function SplitForm({ asset, onDone, onCancel }: RegroupFormProps) {
  const id = useId();
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [name, setName] = useState("");
  const { shown, more } = useFirstFiles(asset.files);
  // One that was chosen may have gone to another asset in the meantime.
  const fileIds = asset.files.filter((file) => chosen.has(file.id)).map((file) => file.id);
  const left = asset.files.length - fileIds.length;
  const { make, isPending, problem } = useRegroup<SplitAssetRequest>({
    send: async (request) => {
      const { id: partId } = await sendJson<Created>("POST", `/assets/${asset.id}/split`, request);
      const part = { id: partId, name: request.name };
      return { type: "split", asset, goneIds: [], files: request.fileIds.length, part };
    },
    shownIds: [asset.id],
    onDone,
  });
  const choose = (fileId: string, isChosen: boolean): void => {
    const others = [...chosen].filter((other) => other !== fileId);
    setChosen(new Set(isChosen ? [...others, fileId] : others));
  };
  return (
    <FormFrame
      title="Split Asset"
      action="Split Asset"
      canSend={fileIds.length > 0 && left > 0}
      isPending={isPending}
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
      <label htmlFor={id}>Name of the new asset</label>
      <input
        id={id}
        required
        maxLength={MAX_NAME}
        dir="auto"
        value={name}
        onChange={({ target }) => setName(target.value)}
      />
      <div className="foretold">
        {fileIds.length === 0 ? (
          <p>Choose the files that go into the new asset.</p>
        ) : left === 0 ? (
          <p>
            Leave at least one file in <Name>{asset.name}</Name>.
          </p>
        ) : (
          <p>
            {formatCount(fileIds.length, "file")} {fileIds.length === 1 ? "goes" : "go"} into the
            new asset, and {formatCount(left, "file")} {left === 1 ? "stays" : "stay"} in{" "}
            <Name>{asset.name}</Name>.
          </p>
        )}
        <p>Both keep the description, tags, status and license.</p>
      </div>
    </FormFrame>
  );
}
