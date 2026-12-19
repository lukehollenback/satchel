import "../styles/asset.css";

import { type RefObject, useEffect, useRef, useState } from "react";

import type { AssetDetailsView } from "../../../src/api/contract.ts";
import type { Address } from "../address.ts";
import { Glyph } from "../glyph.tsx";
import { go, readCurrentAddress } from "../navigation.tsx";
import { Loaded } from "../page.tsx";
import { useRead } from "../queries.ts";
import { Sheet } from "../sheet.tsx";
import { useEditState } from "../use-edit.ts";
import { LicenseCard } from "./applied-license.tsx";
import { AssetEdit, Unsaved, type UnsavedProps } from "./asset-edit.tsx";
import { AssetFacts } from "./asset-facts.tsx";
import { AssetFiles } from "./asset-files.tsx";
import { AssetNotices } from "./asset-notices.tsx";
import { AssetPack, AssetTitle } from "./asset-title.tsx";
import { Regroup } from "./regroup.tsx";
import { type RegroupDraft, useRegroupDraft } from "./regroup-draft.ts";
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
  const { id, unsaved } = useHeld(address.asset);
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
      unsaved={unsaved}
      onRegrouped={tell}
    />
  );
}

/**
 * The asset to show. One in which something was typed stays until the person has said what becomes
 * of that, also when the address has another one already.
 */
function useHeld(asked: string | undefined) {
  const [id, setId] = useState(asked);
  const { hasTyped, discard } = useEditState(id ?? "");
  const isHeld = asked !== undefined && asked !== id && hasTyped;
  if (asked !== id && !isHeld) setId(asked);
  const keep = (): void => {
    if (id !== undefined) go({ ...readCurrentAddress(), asset: id }, { isReplacing: true });
  };
  return { id, unsaved: isHeld ? { onKeep: keep, onDiscard: discard } : null };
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
  /** When another asset waits for what becomes of the changes to this one. */
  readonly unsaved: UnsavedProps | null;
  readonly onRegrouped: (done: Regrouped) => void;
}

function OpenAsset({ id, address, top, done, unsaved, onRegrouped }: OpenAssetProps) {
  const asset = useRead<AssetDetailsView>(`/assets/${id}`);
  const form = useRegroupDraft(id);
  const { isOpen: isEditing, open: startEditing } = useEditState(id);
  useFocusOfEdit(top, id, isEditing);
  const focusLastField = useLastField(top);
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
        if (form === undefined && !isEditing) close();
      }}
    >
      <div ref={top} className="asset-top">
        <div className="asset-title">
          {asset.data !== undefined && <AssetTitle asset={asset.data} isEditing={isEditing} />}
        </div>
        {asset.data !== undefined && !isEditing && form === undefined && (
          <button
            type="button"
            className="round edit-asset"
            aria-label="Edit"
            title="Edit"
            onClick={startEditing}
          >
            <Glyph name="edit" />
          </button>
        )}
        <button type="button" className="round" aria-label="Close" title="Close" onClick={close}>
          <Glyph name="close" />
        </button>
      </div>
      {asset.data !== undefined && <AssetPack asset={asset.data} address={address} />}
      {/* Always there, so that a screen reader says what comes into it. */}
      <div role="status">{done !== null && <RegroupedNote done={done} address={address} />}</div>
      {unsaved !== null && (
        <Unsaved
          {...unsaved}
          onKeep={() => {
            unsaved.onKeep();
            focusLastField();
          }}
        />
      )}
      <Loaded query={asset}>
        {(details) =>
          isEditing ? (
            <AssetEdit key={id} asset={details} />
          ) : (
            <AssetDetails
              key={id}
              asset={details}
              form={form}
              onEdit={startEditing}
              onRegrouped={onRegrouped}
            />
          )
        }
      </Loaded>
    </Sheet>
  );
}

/** The first field when a person begins to edit, and "Edit" again when they are done. */
function useFocusOfEdit(top: RefObject<HTMLElement | null>, id: string, isEditing: boolean): void {
  const before = useRef({ id, isEditing });
  useEffect(() => {
    const last = before.current;
    before.current = { id, isEditing };
    if (last.id !== id || last.isEditing === isEditing) return;
    const panel = top.current?.closest(".asset");
    const focused = document.activeElement;
    // Who went on elsewhere while it was saved stays there.
    if (focused !== document.body && !panel?.contains(focused)) return;
    const next = isEditing ? "form input" : ".edit-asset";
    panel?.querySelector<HTMLElement>(next)?.focus();
  }, [top, id, isEditing]);
}

/** Gives what goes back to the field of the form that had the focus last, or else to the first. */
function useLastField(top: RefObject<HTMLElement | null>): () => void {
  const last = useRef<Element | null>(null);
  useEffect(() => {
    const panel = top.current?.closest<HTMLElement>(".asset");
    const note = ({ target }: FocusEvent): void => {
      if (target instanceof Element && target.closest("form") !== null) last.current = target;
    };
    panel?.addEventListener("focusin", note);
    return () => panel?.removeEventListener("focusin", note);
  }, [top]);
  return () => {
    const panel = top.current?.closest(".asset");
    const isThere = panel?.contains(last.current) === true;
    const field = isThere ? last.current : panel?.querySelector("form input");
    if (field instanceof HTMLElement) field.focus();
  };
}

interface AssetDetailsProps {
  readonly asset: AssetDetailsView;
  readonly form: RegroupDraft | undefined;
  readonly onEdit: () => void;
  readonly onRegrouped: (done: Regrouped) => void;
}

function AssetDetails({ asset, form, onEdit, onRegrouped }: AssetDetailsProps) {
  const { description, tags, license, hasOwnLicense, notices } = asset;
  const isAskedForLicense = notices.some(({ type }) => type === "choose-license");
  return (
    <>
      {/* What is chosen in a form would be lost with it. */}
      <AssetNotices asset={asset} onRename={form === undefined ? onEdit : null} />
      <Stage asset={asset} />
      {description !== null && (
        <p className="prose" dir="auto">
          {description}
        </p>
      )}
      <TagList tags={tags} />
      <AssetFacts asset={asset} />
      {/* The notice says it already, and with what can be done about it. */}
      {(license !== null || !isAskedForLicense) && (
        <LicenseCard license={license} isOwn={hasOwnLicense} />
      )}
      <AssetFiles files={asset.files} />
      <Regroup asset={asset} draft={form} onDone={onRegrouped} />
    </>
  );
}
