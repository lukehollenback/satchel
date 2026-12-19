import type { AssetDetailsView } from "../../../src/api/contract.ts";
import { Glyph } from "../glyph.tsx";
import { NarrowTo } from "../library/narrow-to.tsx";

type Tags = AssetDetailsView["tags"];

/** The tags of an asset or a pack. Those that an asset has from its pack stand apart (spec §3.1). */
export function TagList({ tags }: { readonly tags: Tags }) {
  const own = tags.filter(({ isFromPack }) => !isFromPack);
  const inherited = tags.filter(({ isFromPack }) => isFromPack);
  return (
    <>
      <Tags label="Tags" tags={own} />
      <Tags label="Tags of the Pack" tags={inherited} />
    </>
  );
}

function Tags({ label, tags }: { readonly label: string; readonly tags: Tags }) {
  if (tags.length === 0) return null;
  return (
    <ul className="tags" aria-label={label}>
      {tags.map(({ name, isFromPack }) => (
        <li key={name}>
          <NarrowTo to={{ kind: "tag", value: name }}>
            <Glyph
              name={isFromPack ? "pack" : "tag"}
              label={isFromPack ? "From Pack" : undefined}
            />
            <bdi>{name}</bdi>
          </NarrowTo>
        </li>
      ))}
    </ul>
  );
}
