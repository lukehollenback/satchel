import type { KeyboardEvent } from "react";

import type { AssetCardView, PackAssets } from "../../../src/api/contract.ts";
import { LeavingButton } from "../leaving-button.tsx";
import { useReadParts } from "../queries.ts";
import { useSettled } from "../use-settled.ts";

const FOUND_AT_ONCE = 50;
/** After the last letter, so that not each of them is searched for. */
const SEARCH_DELAY_MS = 200;
const MAX_SEARCH = 300;

export interface AssetFinderProps {
  readonly packId: string;
  /** The one that is not offered, because it is chosen already. */
  readonly leftOutId: string;
  readonly chosenIds: ReadonlySet<string>;
  /** What is looked for. */
  readonly text: string;
  readonly onType: (text: string) => void;
  readonly onAdd: (card: AssetCardView) => void;
  readonly onLeaveOut: (id: string) => void;
}

/** Finds assets of a pack by what is known of them, and lets a person choose some. */
export function AssetFinder(props: AssetFinderProps) {
  const { packId, leftOutId, chosenIds, text, onType, onAdd, onLeaveOut } = props;
  const query = useSettled(text.trim(), SEARCH_DELAY_MS);
  const params = new URLSearchParams({ limit: String(FOUND_AT_ONCE) });
  if (query !== "") params.set("query", query);
  const found = useReadParts<PackAssets>(`/packs/${packId}/assets`, params);
  const cards = (found.data?.pages ?? [])
    .flatMap(({ items }) => items)
    .filter(({ id }) => id !== leftOutId);
  // Enter looks for something here, and must not send the form.
  const keepForm = (event: KeyboardEvent): void => {
    if (event.key === "Enter") event.preventDefault();
  };
  return (
    <fieldset>
      <legend>Assets of This Pack</legend>
      <input
        type="search"
        aria-label="Find Assets of This Pack"
        placeholder="Name, Tag or Path"
        maxLength={MAX_SEARCH}
        value={text}
        onKeyDown={keepForm}
        onChange={({ target }) => onType(target.value)}
      />
      <ul className="choices">
        {cards.map((card) => (
          <li key={card.id}>
            <label>
              <input
                type="checkbox"
                checked={chosenIds.has(card.id)}
                onChange={({ target }) => (target.checked ? onAdd(card) : onLeaveOut(card.id))}
              />
              <span>
                <bdi>{card.name}</bdi> <bdi className="quiet">{card.path}</bdi>
              </span>
            </label>
          </li>
        ))}
      </ul>
      {found.error !== null && <p className="no">{found.error.message}</p>}
      {found.data !== undefined && cards.length === 0 && (
        <p className="quiet">No other asset of this pack matches.</p>
      )}
      {found.hasNextPage && (
        <LeavingButton isWaiting={found.isFetching} onClick={() => void found.fetchNextPage()}>
          Show More Assets
        </LeavingButton>
      )}
    </fieldset>
  );
}
