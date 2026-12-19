import type { FacetsView, PackDetailsView } from "../../../src/api/contract.ts";
import type { Info, LibraryFilter } from "../address.ts";
import { useReadAll } from "../queries.ts";
import { pathOfDetails } from "./one-pack.tsx";

/** Of something that the library has no assets of any more, so that only its id is known. */
const GONE = "No Assets";
const UNREAD = "…";

/** The name of something that the library is narrowed to, as a person knows it. */
export type NameOf = (info: Info) => string;

/** An address has only ids. The whole library names all but the packs, of which there are many. */
export function useNames({ packId = [] }: LibraryFilter, all: FacetsView): NameOf {
  const packs = useReadAll<PackDetailsView>(packId.map(pathOfDetails));
  const lists = { collection: all.collections, vendor: all.vendors, license: all.licenses };
  return ({ kind, value }) => {
    if (kind === "tag") return value;
    if (kind !== "pack") return lists[kind].find((one) => one.value === value)?.name ?? GONE;
    const pack = packs[packId.indexOf(value)];
    return pack?.data?.name ?? (pack?.isError === true ? GONE : UNREAD);
  };
}
