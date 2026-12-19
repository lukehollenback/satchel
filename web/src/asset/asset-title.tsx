import type { AssetDetailsView } from "../../../src/api/contract.ts";
import type { Address } from "../address.ts";
import { Glyph } from "../glyph.tsx";
import { Link } from "../navigation.tsx";
import { useSmallWindow } from "../small-window.ts";
import { formatLength, formatNumber, KIND_NAMES } from "../words.ts";
import { soundOf } from "./files.ts";

export interface AssetTitleProps {
  readonly asset: AssetDetailsView;
  readonly address: Address;
  /** Whether the fields below take the place of the name. */
  readonly isEditing: boolean;
}

/** What the asset is, and the pack that it belongs to (AC-U178). */
export function AssetTitle({ asset, address: { filter }, isEditing }: AssetTitleProps) {
  const { id, name, kind, packId, packName } = asset;
  const isSmall = useSmallWindow();
  const size = describeSize(asset);
  // A sheet would lie over the pack.
  const open = isSmall ? {} : { asset: id };
  return (
    <>
      {isEditing ? <h1>Edit Asset</h1> : <h1 dir="auto">{name}</h1>}
      <p className="asset-kind quiet">
        <Glyph name={kind} />
        <span>{KIND_NAMES[kind]}</span>
        {size !== null && <span>{size}</span>}
      </p>
      <Link to={{ page: "pack", id: packId, ...open, filter }} className="asset-pack">
        <Glyph name="pack" label="Pack" />
        <bdi className="cut">{packName}</bdi>
      </Link>
    </>
  );
}

function describeSize(asset: AssetDetailsView): string | null {
  const { width, height } = asset;
  const length = soundOf(asset)?.durationMs ?? null;
  if (length !== null) return formatLength(length);
  if (width === null || height === null) return null;
  return `${formatNumber(width)} × ${formatNumber(height)}`;
}
