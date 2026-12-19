import { useEffect, useState } from "react";

import type { PackAssets, Shelves } from "../../../src/api/contract.ts";
import { filterParams, type LibraryFilter, onlyPackOf } from "../address.ts";
import { cameFromHistory } from "../navigation.tsx";
import { type PartOf, useReadParts } from "../queries.ts";
import { assetsPerShelf } from "./shelf-places.ts";

const SHELVES_AT_ONCE = 30;
const ASSETS_AT_ONCE = 200;
const SHELVES = "/shelves";

export type ShelvesPart = PartOf<Shelves>;
export type AssetsPart = PartOf<PackAssets>;
/** The shelves of the packs that match, or the assets of the one that the filter has. */
export type ListPart = ShelvesPart | AssetsPart;

const pathOfPack = (packId: string): string => `/packs/${packId}/assets`;

/** Whether these are shelves. All parts of one list are of one kind. */
export const areShelves = (parts: readonly ListPart[]): parts is readonly ShelvesPart[] =>
  parts[0]?.path === SHELVES;

/** The pack whose assets these are. The filter can have another one by now. */
export const packOfPart = ({ path }: ListPart): string => path.split("/")[2] ?? "";

/** A window is wider than the screen when the browser is zoomed out. */
const readPerShelf = (): number => assetsPerShelf(Math.max(screen.width, innerWidth));

/** Enough for the widest window so far. It grows on another screen or with another zoom (AC-U103). */
function usePerShelf(): number {
  const [perShelf, setPerShelf] = useState(readPerShelf);
  useEffect(() => {
    const grow = (): void => setPerShelf((before) => Math.max(before, readPerShelf()));
    addEventListener("resize", grow);
    return () => removeEventListener("resize", grow);
  }, []);
  return perShelf;
}

export type List = ReturnType<typeof useList>;

/** What the library shows under a filter, read part by part. */
export function useList(filter: LibraryFilter) {
  const perShelf = usePerShelf();
  const packId = onlyPackOf(filter);
  const key = filterParams(filter).toString();
  const { packId: _, ...others } = filter;
  const params = filterParams(packId === null ? filter : others);
  params.set("limit", String(packId === null ? SHELVES_AT_ONCE : ASSETS_AT_ONCE));
  if (packId === null) params.set("perShelf", String(perShelf));
  // What narrows the library starts at the top, however a person came to it. Coming back does not,
  // and neither does the same list with more on each shelf. A link to one pack is a new list too.
  const [asked, setAsked] = useState(() => ({
    key,
    perShelf,
    isSamePlace: packId === null || cameFromHistory(),
  }));
  if (asked.key !== key) setAsked({ key, perShelf, isSamePlace: cameFromHistory() });
  else if (asked.perShelf !== perShelf) setAsked({ key, perShelf, isSamePlace: true });
  const query = useReadParts<ListPart>(packId === null ? SHELVES : pathOfPack(packId), params);
  return { query, isSamePlace: asked.isSamePlace };
}
