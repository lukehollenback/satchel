import "../styles/asset.css";

import { type RefObject, useEffect, useRef, useState } from "react";

import type { AssetDetailsView } from "../../../src/api/contract.ts";
import type { Address } from "../address.ts";
import { go, Link, readCurrentAddress } from "../navigation.tsx";
import { Loaded } from "../page.tsx";
import { useRead } from "../queries.ts";
import { formatLength, formatNumber, KIND_NAMES } from "../words.ts";
import { AppliedLicense, LicenseTerms } from "./applied-license.tsx";
import { AssetFiles } from "./asset-files.tsx";
import { CopyPath } from "./copy-path.tsx";
import { soundOf } from "./files.ts";
import { Regroup } from "./regroup.tsx";
import { type Regrouped, RegroupedNote } from "./regrouped.tsx";
import { Stage } from "./stage.tsx";
import { TagList } from "./tag-list.tsx";

export interface AssetPanelProps {
  /** The library or a pack, with the asset that is open in it. */
  readonly address: Address;
}

/** What was done last, until another asset is opened. */
interface Note {
  readonly done: Regrouped;
  readonly isSeen: boolean;
}

/** The open asset, beside the library or a pack (spec §11, AC-U91). */
export function AssetPanel({ address }: AssetPanelProps) {
  const { asset: id, ...closed } = address;
  const panel = useRef<HTMLElement>(null);
  const [note, setNote] = useState<Note | null>(null);
  const isHere = note !== null && note.done.asset.id === id;
  // It is told once. Who comes back to the asset later does not need it again (AC-U99).
  if (isHere && !note.isSeen) setNote({ ...note, isSeen: true });
  if (note?.isSeen && !isHere) setNote(null);
  useFocusWhenOpened(panel, id);
  const tell = (done: Regrouped): void => {
    setNote({ done, isSeen: false });
    const current = readCurrentAddress();
    // It can be another one by now, or none.
    if (current.asset !== done.asset.id && !done.goneIds.includes(current.asset ?? "")) return;
    go({ ...current, asset: done.asset.id }, { isReplacing: true });
    focusTop(panel.current);
  };
  if (id === undefined) return null;
  return (
    <aside ref={panel} className="asset" aria-label="Asset" tabIndex={-1}>
      <button type="button" className="plain close" onClick={() => go(closed)}>
        Close
      </button>
      {/* Always there, so that a screen reader says what comes into it. */}
      <div role="status">{isHere && <RegroupedNote done={note.done} address={address} />}</div>
      <OpenAsset key={id} id={id} address={address} onRegrouped={tell} />
    </aside>
  );
}

/** A reload opens the same asset and leaves the focus alone. Only a person moves it. */
function useFocusWhenOpened(panel: RefObject<HTMLElement | null>, id: string | undefined): void {
  const shown = useRef(id);
  useEffect(() => {
    if (shown.current === id) return;
    shown.current = id;
    focusTop(panel.current);
  }, [panel, id]);
}

function focusTop(panel: HTMLElement | null): void {
  if (panel === null) return;
  panel.focus();
  panel.scrollTop = 0;
}

interface OpenAssetProps {
  readonly id: string;
  readonly address: Address;
  readonly onRegrouped: (done: Regrouped) => void;
}

function OpenAsset({ id, ...props }: OpenAssetProps) {
  const asset = useRead<AssetDetailsView>(`/assets/${id}`);
  return <Loaded query={asset}>{(details) => <AssetDetails {...props} asset={details} />}</Loaded>;
}

interface AssetDetailsProps extends Omit<OpenAssetProps, "id"> {
  readonly asset: AssetDetailsView;
}

function AssetDetails({ asset, address, onRegrouped }: AssetDetailsProps) {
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
      <Regroup asset={asset} onDone={onRegrouped} />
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
