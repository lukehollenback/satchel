import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";

import { type Address, idInPanel, withPanel } from "../address.ts";
import { AssetPanel } from "../asset/asset-panel.tsx";
import { go, readCurrentAddress } from "../navigation.tsx";
import { focusPanel } from "../side-panel.tsx";
import { discardEdit, isBeingEdited, useUnsaved } from "../use-edit.ts";
import { isInView } from "../use-edit-focus.ts";
import { isFocusLost } from "./focus-back.ts";
import { type JudgedPack, PackPanel } from "./pack-panel.tsx";
import { editsOfPack, isOpenedForForm, leavePackPanel, openerOf } from "./pack-panel-steps.ts";

export interface SidePanelsProps {
  /** The library or a pack, with what is open in it. */
  readonly address: Address;
  /** The pack of the page, once it was read. The library has none. */
  readonly pack?: JudgedPack | null;
}

/** The open asset or the panel of the pack, of which only one is there (spec §11, AC-U212). */
export function SidePanels({ address, pack = null }: SidePanelsProps) {
  const { id, unsaved } = useHeld(address);
  const top = useRef<HTMLDivElement>(null);
  useFocusOfPanel(top, id, address.id);
  const isOfPack = id !== undefined && id === address.id;
  const panel = { top, unsaved, onClose: () => go(withPanel(address, undefined)) };
  return (
    <>
      <AssetPanel {...panel} id={isOfPack ? undefined : id} address={address} />
      {isOfPack && pack !== null && <PackPanel {...panel} {...pack} />}
    </>
  );
}

/**
 * The id of what the panel shows. That in which something was typed stays until the person has said
 * what becomes of it, also when the address has something else already.
 */
function useHeld(address: Address) {
  const asked = idInPanel(address);
  const [id, setId] = useState(asked);
  const isPack = (one: string | undefined): one is string =>
    one !== undefined && one === address.id;
  const edits = id === undefined ? [] : isPack(id) ? editsOfPack(id) : [id];
  const hasTyped = useUnsaved(edits).length > 0;
  const isHeld = asked !== undefined && asked !== id && hasTyped;
  if (asked !== id && !isHeld) setId(asked);
  const keep = (): void => {
    // It waited for this one, and is not opened now.
    if (isPack(asked)) leavePackPanel(asked);
    go(withPanel(readCurrentAddress(), id), { isReplacing: true });
  };
  const discard = (): void => edits.forEach(discardEdit);
  return { id, unsaved: isHeld ? { onKeep: keep, onDiscard: discard } : null };
}

/**
 * Moves the focus into a panel that a person opens. A reload opens the same one and leaves the focus
 * alone. That of an asset goes back to its cell (`useFocusBack`), and that of the pack to its button.
 */
function useFocusOfPanel(
  top: RefObject<HTMLElement | null>,
  id: string | undefined,
  packId: string | undefined,
): void {
  const shown = useRef(id);
  const isBack = useRef(false);
  // What was typed about the pack before a look at another page is in view again.
  useLayoutEffect(() => {
    const address = readCurrentAddress();
    if (packId === undefined || idInPanel(address) !== undefined) return;
    if (!editsOfPack(packId).some(isBeingEdited)) return;
    isBack.current = true;
    go(withPanel(address, packId), { isReplacing: true });
  }, [packId]);
  useEffect(() => {
    const { current: before } = shown;
    if (before === id) return;
    shown.current = id;
    if (id !== undefined && !isBack.current) focusPanel(top.current, isOpenedForForm(id));
    isBack.current = false;
    if (before === undefined || before !== packId) return;
    if (id === undefined) focusOpener(before);
    leavePackPanel(before);
  }, [top, id, packId]);
}

/** The button that opened the panel of the pack, or the page when nobody sees that (AC-U194). */
function focusOpener(packId: string): void {
  const opener = openerOf(packId);
  // Who went on with something else is not called back.
  if (!isFocusLost() && document.activeElement !== opener) return;
  const next = opener !== null && isInView(opener) ? opener : document.querySelector("main");
  next?.focus({ preventScroll: true });
}
