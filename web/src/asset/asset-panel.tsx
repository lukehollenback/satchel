import "../styles/asset.css";

import { type RefObject, useEffect, useRef } from "react";

import type { AssetDetailsView } from "../../../src/api/contract.ts";
import type { Address } from "../address.ts";
import { go, Link } from "../navigation.tsx";
import { Loaded } from "../page.tsx";
import { useRead } from "../queries.ts";
import { formatLength, formatNumber, KIND_NAMES } from "../words.ts";
import { AppliedLicense, LicenseTerms } from "./applied-license.tsx";
import { AssetFiles } from "./asset-files.tsx";
import { CopyPath } from "./copy-path.tsx";
import { soundOf } from "./files.ts";
import { Stage } from "./stage.tsx";
import { TagList } from "./tag-list.tsx";

export interface AssetPanelProps {
  /** The library or a pack, with the asset that is open in it. */
  readonly address: Address;
}

/** The open asset, beside the library or a pack (spec §11, AC-U91). */
export function AssetPanel({ address }: AssetPanelProps) {
  const { asset: id, ...closed } = address;
  const panel = useRef<HTMLElement>(null);
  useFocusWhenOpened(panel, id);
  if (id === undefined) return null;
  return (
    <aside ref={panel} className="asset" aria-label="Asset" tabIndex={-1}>
      <button type="button" className="plain close" onClick={() => go(closed)}>
        Close
      </button>
      <OpenAsset key={id} id={id} address={address} />
    </aside>
  );
}

/** A reload opens the same asset and leaves the focus alone. Only a person moves it. */
function useFocusWhenOpened(panel: RefObject<HTMLElement | null>, id: string | undefined): void {
  const shown = useRef(id);
  useEffect(() => {
    if (shown.current === id) return;
    shown.current = id;
    panel.current?.focus();
    if (panel.current !== null) panel.current.scrollTop = 0;
  }, [panel, id]);
}

interface OpenAssetProps {
  readonly id: string;
  readonly address: Address;
}

function OpenAsset({ id, address }: OpenAssetProps) {
  const asset = useRead<AssetDetailsView>(`/assets/${id}`);
  return (
    <Loaded query={asset}>{(details) => <AssetDetails asset={details} address={address} />}</Loaded>
  );
}

interface AssetDetailsProps {
  readonly asset: AssetDetailsView;
  readonly address: Address;
}

function AssetDetails({ asset, address }: AssetDetailsProps) {
  const { name, isAgentNamed, description, tags, path, license, hasOwnLicense, files } = asset;
  return (
    <>
      <h1 dir="auto">{name}</h1>
      {isAgentNamed && <p className="quiet">An agent chose this name, and nobody checked it.</p>}
      <p className="quiet">{describeKind(asset)}</p>
      <Stage asset={asset} />
      {description !== null && (
        <p className="prose" dir="auto">
          {description}
        </p>
      )}
      {tags.length > 0 && <TagList tags={tags} />}
      <CopyPath path={path} />
      <section>
        <h2>License</h2>
        <AppliedLicense license={license} />
        {hasOwnLicense && <p className="quiet">Only of this asset, not of its pack.</p>}
        {license !== null && <LicenseTerms terms={license.terms} />}
      </section>
      <section>
        <h2>Pack</h2>
        <p>
          <Link
            to={{ page: "pack", id: asset.packId, asset: asset.id, filter: address.filter }}
            dir="auto"
          >
            {asset.packName}
          </Link>
        </p>
      </section>
      <AssetFiles files={files} />
    </>
  );
}

function describeKind(asset: AssetDetailsView): string {
  const { kind, width, height } = asset;
  const length = soundOf(asset)?.durationMs ?? null;
  if (length !== null) return `${KIND_NAMES[kind]}, ${formatLength(length)} long`;
  const size =
    width === null || height === null
      ? ""
      : `, ${formatNumber(width)} × ${formatNumber(height)} pixels`;
  return `${KIND_NAMES[kind]}${size}`;
}
