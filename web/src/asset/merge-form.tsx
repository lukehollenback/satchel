import { useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";

import type {
  AssetCardView,
  AssetDetailsView,
  MergeAssetsRequest,
  Merged,
} from "../../../src/api/contract.ts";
import { sendJson } from "../api.ts";
import { Name } from "../inbox/item-frame.tsx";
import { keyOfRead, useReadAll } from "../queries.ts";
import { formatCount } from "../words.ts";
import { AssetFinder } from "./asset-finder.tsx";
import { FormFrame, type RegroupFormProps } from "./regroup.tsx";
import { useRegroup } from "./use-regroup.ts";

/** The files of one that are named in the list. The panel of the asset has all of them. */
const FILES_SHOWN = 3;

type Chosen = Pick<AssetCardView, "id" | "name">;

interface MergeInput {
  readonly kept: AssetDetailsView;
  readonly others: readonly AssetDetailsView[];
}

async function sendMerge({ kept, others }: MergeInput) {
  const request: MergeAssetsRequest = {
    revision: kept.revision,
    others: others.map(({ id, revision }) => ({ assetId: id, revision })),
  };
  const result = await sendJson<Merged>("POST", `/assets/${kept.id}/merge`, request);
  return { type: "merge", asset: kept, goneIds: others.map(({ id }) => id), result } as const;
}

/** Puts the files of several assets of one pack into one of them. */
export function MergeForm({ asset, onDone, onCancel }: RegroupFormProps) {
  const client = useQueryClient();
  const [added, setAdded] = useState<readonly Chosen[]>([]);
  const [keptId, setKeptId] = useState(asset.id);
  const chosen: readonly Chosen[] = [asset, ...added];
  // A card has no revision and no files, so each one is read as its own panel would.
  const read = useReadAll<AssetDetailsView>(added.map(({ id }) => `/assets/${id}`));
  const details = [asset, ...read.flatMap(({ data }) => data ?? [])];
  const kept = details.find(({ id }) => id === keptId);
  const others = details.filter(({ id }) => id !== keptId);
  const isRead = kept !== undefined && details.length === chosen.length;
  const { make, isPending, problem } = useRegroup<MergeInput>({
    send: sendMerge,
    shownIds: chosen.map(({ id }) => id),
    onDone,
  });

  const add = (card: Chosen): void => {
    // It may have been read long ago, and what is merged has to be what is there now.
    void client.invalidateQueries({ queryKey: keyOfRead(`/assets/${card.id}`) });
    setAdded([...added, card]);
  };
  const leaveOut = (id: string): void => {
    setAdded(added.filter((one) => one.id !== id));
    if (keptId === id) setKeptId(asset.id);
  };
  return (
    <FormFrame
      title="Merge"
      action={added.length === 0 ? "Merge" : `Merge ${formatCount(chosen.length, "Asset")}`}
      canSend={added.length > 0 && isRead}
      isPending={isPending}
      problem={problem}
      onSend={() => {
        if (kept !== undefined) make({ kept, others });
      }}
      onCancel={onCancel}
    >
      <AssetFinder
        packId={asset.packId}
        leftOutId={asset.id}
        chosenIds={new Set(added.map(({ id }) => id))}
        onAdd={add}
        onLeaveOut={leaveOut}
      />
      {added.length > 0 && (
        <MergedAssets
          chosen={chosen}
          details={details}
          problems={read.map(({ error }) => error?.message ?? null)}
          keptId={keptId}
          onKeep={setKeptId}
          onLeaveOut={leaveOut}
        />
      )}
      <div className="foretold">
        {added.length === 0 ? (
          <p>Choose at least one other asset of this pack.</p>
        ) : isRead ? (
          <Foretold kept={kept} others={others} />
        ) : (
          <p className="quiet">Loading…</p>
        )}
      </div>
    </FormFrame>
  );
}

function Foretold({ kept, others }: MergeInput) {
  const files = [kept, ...others].reduce((sum, one) => sum + one.files.length, 0);
  const [only] = others.length === 1 ? others : [];
  return (
    <p>
      All {formatCount(files, "file")} go into <Name>{kept.name}</Name>, which keeps its name.{" "}
      {only ? (
        <>
          <Name>{only.name}</Name> is gone afterwards.
        </>
      ) : (
        `The other ${others.length} assets are gone afterwards.`
      )}
    </p>
  );
}

interface MergedAssetsProps {
  readonly chosen: readonly Chosen[];
  /** Of those that were read. */
  readonly details: readonly AssetDetailsView[];
  /** Why one could not be read, for each one after the first. */
  readonly problems: readonly (string | null)[];
  readonly keptId: string;
  readonly onKeep: (id: string) => void;
  readonly onLeaveOut: (id: string) => void;
}

function MergedAssets(props: MergedAssetsProps) {
  const { chosen, details, problems, keptId, onKeep, onLeaveOut } = props;
  const group = useId();
  return (
    <fieldset>
      <legend>Which one keeps its name?</legend>
      <ul className="merged">
        {chosen.map(({ id, name }, index) => {
          const one = details.find((candidate) => candidate.id === id);
          const problem = problems[index - 1] ?? null;
          return (
            <li key={id}>
              <label>
                <input
                  type="radio"
                  name={group}
                  checked={id === keptId}
                  onChange={() => onKeep(id)}
                />
                <Name>{one?.name ?? name}</Name>
              </label>
              {index > 0 && (
                <button
                  type="button"
                  className="plain"
                  aria-label={`Leave Out ${name}`}
                  onClick={() => onLeaveOut(id)}
                >
                  Leave Out
                </button>
              )}
              {one !== undefined && <FileNames files={one.files} />}
              {problem !== null && <p className="bad">{problem}</p>}
            </li>
          );
        })}
      </ul>
    </fieldset>
  );
}

function FileNames({ files }: Pick<AssetDetailsView, "files">) {
  const more = files.length - FILES_SHOWN;
  return (
    <ul className="quiet">
      {files.slice(0, FILES_SHOWN).map(({ id, path }) => (
        <li key={id} dir="auto">
          {path}
        </li>
      ))}
      {more > 0 && <li>and {formatCount(more, "more file")}</li>}
    </ul>
  );
}
