import { type KeyboardEvent, useEffect, useState } from "react";

import type { AssetCardView, PackAssets } from "../../../src/api/contract.ts";
import { useReadParts } from "../queries.ts";

const FOUND_AT_ONCE = 50;
/** After the last letter, so that not each of them is searched for. */
const SEARCH_DELAY_MS = 200;
const MAX_SEARCH = 300;

export interface AssetFinderProps {
  readonly packId: string;
  /** The one that is not offered, because it is chosen already. */
  readonly leftOutId: string;
  readonly chosenIds: ReadonlySet<string>;
  readonly onAdd: (card: AssetCardView) => void;
  readonly onLeaveOut: (id: string) => void;
}

/** Finds assets of a pack by what is known of them, and lets a person choose some. */
export function AssetFinder(props: AssetFinderProps) {
  const { packId, leftOutId, chosenIds, onAdd, onLeaveOut } = props;
  const [text, setText] = useState("");
  const query = useDelayed(text.trim());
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
        aria-label="Find assets of this pack"
        placeholder="Search names, tags and file paths"
        maxLength={MAX_SEARCH}
        value={text}
        onKeyDown={keepForm}
        onChange={({ target }) => setText(target.value)}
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
      {found.error !== null && <p className="bad">{found.error.message}</p>}
      {found.data !== undefined && cards.length === 0 && (
        <p className="quiet">No other asset of this pack matches.</p>
      )}
      {found.hasNextPage && (
        <button
          type="button"
          className="plain"
          aria-disabled={found.isFetching}
          onClick={() => {
            if (!found.isFetching) void found.fetchNextPage();
          }}
        >
          Show More Assets
        </button>
      )}
    </fieldset>
  );
}

function useDelayed(value: string): string {
  const [delayed, setDelayed] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDelayed(value), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [value]);
  return delayed;
}
