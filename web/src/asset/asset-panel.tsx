import "../styles/asset.css";

import { type RefObject, useEffect, useRef, useState } from "react";

import type { AssetDetailsView } from "../../../src/api/contract.ts";
import type { Address } from "../address.ts";
import { Glyph } from "../glyph.tsx";
import { go, readCurrentAddress } from "../navigation.tsx";
import { Loaded } from "../page.tsx";
import { useRead } from "../queries.ts";
import { Sheet } from "../sheet.tsx";
import { LicenseCard } from "./applied-license.tsx";
import { AssetFacts } from "./asset-facts.tsx";
import { AssetFiles } from "./asset-files.tsx";
import { AssetNotices } from "./asset-notices.tsx";
import { AssetTitle } from "./asset-title.tsx";
import { Regroup, type RegroupForm } from "./regroup.tsx";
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

/** The open asset, beside the library or a pack, or over it in a small window (spec §11, AC-U91). */
export function AssetPanel({ address }: AssetPanelProps) {
  const id = address.asset;
  const top = useRef<HTMLDivElement>(null);
  const [note, setNote] = useState<Note | null>(null);
  const isHere = note !== null && note.done.asset.id === id;
  // It is told once. Who comes back to the asset later does not need it again (AC-U99).
  if (isHere && !note.isSeen) setNote({ ...note, isSeen: true });
  if (note?.isSeen && !isHere) setNote(null);
  useFocusWhenOpened(top, id);
  const tell = (done: Regrouped): void => {
    setNote({ done, isSeen: false });
    const current = readCurrentAddress();
    // It can be another one by now, or none.
    if (current.asset !== done.asset.id && !done.goneIds.includes(current.asset ?? "")) return;
    go({ ...current, asset: done.asset.id }, { isReplacing: true });
    focusPanel(top.current);
  };
  if (id === undefined) return null;
  return (
    <OpenAsset
      id={id}
      address={address}
      top={top}
      done={isHere ? note.done : null}
      onRegrouped={tell}
    />
  );
}

/** A reload opens the same asset and leaves the focus alone. Only a person moves it. */
function useFocusWhenOpened(top: RefObject<HTMLElement | null>, id: string | undefined): void {
  const shown = useRef(id);
  useEffect(() => {
    if (shown.current === id) return;
    shown.current = id;
    focusPanel(top.current);
  }, [top, id]);
}

/** Gives the focus to the panel that something is in, and shows its beginning. */
function focusPanel(inside: HTMLElement | null): void {
  const panel = inside?.closest<HTMLElement>(".asset");
  if (!panel) return;
  panel.focus();
  panel.scrollTop = 0;
}

interface OpenAssetProps {
  readonly id: string;
  readonly address: Address;
  readonly top: RefObject<HTMLDivElement | null>;
  readonly done: Regrouped | null;
  readonly onRegrouped: (done: Regrouped) => void;
}

function OpenAsset({ id, address, top, done, onRegrouped }: OpenAssetProps) {
  const asset = useRead<AssetDetailsView>(`/assets/${id}`);
  const [regrouping, setRegrouping] = useState<{ id: string; form: RegroupForm } | null>(null);
  const form = regrouping?.id === id ? regrouping.form : null;
  const close = (): void => {
    const { asset: _, ...closed } = address;
    go(closed);
  };
  return (
    <Sheet
      label="Asset"
      className="asset"
      // What was chosen and typed would be lost with it (AC-U145).
      onClose={() => {
        if (form === null) close();
      }}
    >
      <div ref={top} className="asset-top">
        <div className="asset-title">
          {asset.data !== undefined && <AssetTitle asset={asset.data} address={address} />}
        </div>
        <button type="button" className="round" aria-label="Close" title="Close" onClick={close}>
          <Glyph name="close" />
        </button>
      </div>
      {/* Always there, so that a screen reader says what comes into it. */}
      <div role="status">{done !== null && <RegroupedNote done={done} address={address} />}</div>
      <Loaded query={asset}>
        {(details) => (
          <AssetDetails
            key={id}
            asset={details}
            form={form}
            onForm={(opened) => setRegrouping(opened && { id, form: opened })}
            onRegrouped={onRegrouped}
          />
        )}
      </Loaded>
    </Sheet>
  );
}

interface AssetDetailsProps {
  readonly asset: AssetDetailsView;
  readonly form: RegroupForm | null;
  readonly onForm: (form: RegroupForm | null) => void;
  readonly onRegrouped: (done: Regrouped) => void;
}

function AssetDetails({ asset, form, onForm, onRegrouped }: AssetDetailsProps) {
  const { description, tags, license, hasOwnLicense } = asset;
  return (
    <>
      <AssetNotices asset={asset} />
      <Stage asset={asset} />
      {description !== null && (
        <p className="prose" dir="auto">
          {description}
        </p>
      )}
      <TagList tags={tags} />
      <AssetFacts asset={asset} />
      <LicenseCard license={license} isOwn={hasOwnLicense} />
      <AssetFiles files={asset.files} />
      <Regroup asset={asset} open={form} onOpen={onForm} onDone={onRegrouped} />
    </>
  );
}
