import type { Shelves } from "../../../src/api/contract.ts";
import { Glyph } from "../glyph.tsx";
import { formatCount, formatNumber, POLICY_RESULT_LABELS } from "../words.ts";
import { InfoButton } from "./info-button.tsx";
import { NarrowTo } from "./narrow-to.tsx";

type Shelf = Shelves["items"][number];

export interface ShelfLineProps
  extends Pick<Shelf, "packId" | "name" | "vendor" | "collection" | "allowed" | "notices"> {
  /** How many of its assets match, or null while that is not known. */
  readonly total: number | null;
}

/** What a shelf says about its pack, above the cells. Its height is also in `shelf-places.ts`. */
export function ShelfLine(props: ShelfLineProps) {
  const { packId, name, vendor, collection, total, allowed, notices } = props;
  return (
    <div className="shelf-line">
      <h2 className="cut">
        <NarrowTo to={{ kind: "pack", value: packId }} className="name" dir="auto" title={name}>
          {name}
        </NarrowTo>
      </h2>
      <InfoButton info={{ kind: "pack", value: packId }} name={name} />
      <span className="from">
        {vendor !== null && <Subject kind="vendor" {...vendor} />}
        {collection !== null && <Subject kind="collection" {...collection} />}
      </span>
      {total !== null && (
        <span className="chip total" title={formatCount(total, "Asset")}>
          <Glyph name="asset" />
          {formatNumber(total)}
          <span className="unseen"> {total === 1 ? "Asset" : "Assets"}</span>
        </span>
      )}
      {allowed !== null && (
        <span className="chip allowed">
          <Glyph name="allowed" />
          {formatNumber(allowed)} {POLICY_RESULT_LABELS.allowed}
        </span>
      )}
      {notices > 0 && (
        <span className="state warn open-notices" title={formatCount(notices, "Notice")}>
          <Glyph name="action" />
          {formatNumber(notices)}
          <span className="unseen"> {notices === 1 ? "Notice" : "Notices"}</span>
        </span>
      )}
    </div>
  );
}

interface SubjectProps {
  readonly kind: "vendor" | "collection";
  readonly id: string;
  readonly name: string;
}

/** Who a pack is from, or what it belongs to. */
function Subject({ kind, id, name }: SubjectProps) {
  return (
    <NarrowTo to={{ kind, value: id }} className="chip" title={name}>
      <Glyph name={kind} />
      <bdi className="cut">{name}</bdi>
    </NarrowTo>
  );
}
