import type { LibraryFilter } from "../address.ts";
import { useGroup } from "./group.ts";

function FollowedTag({ name }: { readonly name: string }) {
  useGroup({ kind: "tag", value: name });
  return null;
}

/** Puts the present names of the tags into a filter that has a former one (spec §3.1, AC-U191). */
export function FollowedTags({ filter: { tag = [] } }: { readonly filter: LibraryFilter }) {
  return tag.map((name) => <FollowedTag key={name} name={name} />);
}
