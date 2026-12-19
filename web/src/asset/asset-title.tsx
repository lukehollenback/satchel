import type { AssetDetailsView } from "../../../src/api/contract.ts";
import { Glyph } from "../glyph.tsx";
import { InfoButton } from "../library/info-button.tsx";
import { NarrowTo } from "../library/narrow-to.tsx";
import { formatLength, formatNumber, KIND_NAMES, STATUS_LABELS } from "../words.ts";
import { soundOf } from "./files.ts";

export interface AssetTitleProps {
  readonly asset: AssetDetailsView;
  /** Whether the fields below take the place of the name. */
  readonly isEditing: boolean;
}

/** What the asset is. */
export function AssetTitle({ asset, isEditing }: AssetTitleProps) {
  const { name, kind, status } = asset;
  const size = describeSize(asset);
  return (
    <>
      {isEditing ? <h1>Edit Asset</h1> : <h1 dir="auto">{name}</h1>}
      <p className="kind-line quiet">
        <NarrowTo to={{ kind: "kind", value: kind }} className="chip">
          <Glyph name={kind} />
          {KIND_NAMES[kind]}
        </NarrowTo>
        {size !== null && <span>{size}</span>}
        {/* That nobody reviewed the pack is a notice, so nothing is said about any other status. */}
        {status === "ignored" && <span>{STATUS_LABELS.ignored}</span>}
      </p>
    </>
  );
}

/** Where the asset belongs: its pack, and whose and what collection that is (AC-U178). */
export function AssetPlace({ asset }: { readonly asset: AssetDetailsView }) {
  const { packId, packName, vendor, collection } = asset;
  const pack = { kind: "pack", value: packId } as const;
  return (
    <div className="asset-place">
      <div className="with-info">
        <NarrowTo to={pack} className="asset-pack">
          <Glyph name="pack" label="Pack" />
          <bdi className="two-lines" title={packName}>
            {packName}
          </bdi>
        </NarrowTo>
        <InfoButton info={pack} name={packName} />
      </div>
      {(vendor !== null || collection !== null) && (
        <div className="facts">
          {vendor !== null && (
            <NarrowTo to={{ kind: "vendor", value: vendor.id }} className="chip">
              <Glyph name="vendor" label="Vendor" />
              <bdi className="two-lines" title={vendor.name}>
                {vendor.name}
              </bdi>
            </NarrowTo>
          )}
          {collection !== null && (
            <NarrowTo to={{ kind: "collection", value: collection.id }} className="chip">
              <Glyph name="collection" label="Collection" />
              <bdi className="two-lines" title={collection.name}>
                {collection.name}
              </bdi>
            </NarrowTo>
          )}
        </div>
      )}
    </div>
  );
}

function describeSize(asset: AssetDetailsView): string | null {
  const { width, height } = asset;
  const length = soundOf(asset)?.durationMs ?? null;
  if (length !== null) return formatLength(length);
  if (width === null || height === null) return null;
  return `${formatNumber(width)} × ${formatNumber(height)}`;
}
