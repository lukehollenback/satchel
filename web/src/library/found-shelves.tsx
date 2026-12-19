import { useCallback, useRef } from "react";

import type { Address } from "../address.ts";
import type { Beside } from "./beside.ts";
import { ReadOn } from "./read-on.tsx";
import type { Anchor } from "./shelf-places.ts";
import { Shelves } from "./shelves.tsx";
import { useStart } from "./start-place.ts";
import type { List, ShelvesPart } from "./use-list.ts";

/** Where a person was in each list, for when they come back (AC-U26). */
const lastPlaces = new Map<string, Anchor | null>();

/** The filter of a list that was read, as `lastPlaces` has it. */
function filterOf(list: string): string {
  const params = new URLSearchParams(list);
  params.delete("limit");
  params.delete("perShelf");
  return params.toString();
}

export interface FoundShelvesProps {
  readonly address: Address;
  readonly list: List;
  readonly parts: readonly ShelvesPart[];
  readonly beside: Beside;
  /** How many match, or null while that is not known. */
  readonly packs: number | null;
  readonly size: number;
}

/** A shelf for each pack that matches. */
export function FoundShelves({ address, list, parts, beside, packs, size }: FoundShelvesProps) {
  // Until the new list is there the last one is shown, and it stays at its own place.
  const shown = parts[0]?.list ?? "";
  const key = filterOf(shown);
  const start = useStart(shown, list.isSamePlace, (from) => lastPlaces.get(filterOf(from)) ?? null);
  const remember = useCallback((anchor: Anchor | null) => void lastPlaces.set(key, anchor), [key]);
  const lastFocus = useRef<string | null>(null);
  return (
    <ReadOn query={list.query} what="packs">
      {(more) => (
        <Shelves
          key={shown}
          shelves={flatten(parts)}
          packs={packs}
          address={address}
          beside={beside}
          size={size}
          start={start}
          onMove={remember}
          lastFocus={lastFocus}
          {...more}
        />
      )}
    </ReadOn>
  );
}

const flattened = new WeakMap<readonly ShelvesPart[], ShelvesPart["items"]>();

/** The same list for the same parts, so that nothing is placed anew without a reason. */
function flatten(parts: readonly ShelvesPart[]): ShelvesPart["items"] {
  const items = flattened.get(parts) ?? parts.flatMap((part) => part.items);
  flattened.set(parts, items);
  return items;
}
