import type { AssetDetailsView } from "../../../src/api/contract.ts";
import type { Address } from "../address.ts";
import { Glyph } from "../glyph.tsx";
import { Link } from "../navigation.tsx";
import { useSmallWindow } from "../small-window.ts";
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
      <p className="asset-kind quiet">
        <Glyph name={kind} />
        <span>{KIND_NAMES[kind]}</span>
        {size !== null && <span>{size}</span>}
        {/* That nobody reviewed the pack is a notice, so nothing is said about any other status. */}
        {status === "ignored" && <span>{STATUS_LABELS.ignored}</span>}
      </p>
    </>
  );
}

export interface AssetPackProps {
  readonly asset: AssetDetailsView;
  /** Where the asset is open, so that the pack keeps the search and the filters. */
  readonly address: Address;
}

/** The pack that the asset belongs to, as a link that opens it (AC-U178). */
export function AssetPack({ asset, address: { filter } }: AssetPackProps) {
  const { id, packId, packName } = asset;
  const isSmall = useSmallWindow();
  // A sheet would lie over the pack.
  const open = isSmall ? {} : { asset: id };
  return (
    <Link to={{ page: "pack", id: packId, ...open, filter }} className="asset-pack">
      <Glyph name="pack" label="Pack" />
      <bdi title={packName}>{packName}</bdi>
    </Link>
  );
}

function describeSize(asset: AssetDetailsView): string | null {
  const { width, height } = asset;
  const length = soundOf(asset)?.durationMs ?? null;
  if (length !== null) return formatLength(length);
  if (width === null || height === null) return null;
  return `${formatNumber(width)} × ${formatNumber(height)}`;
}
