import { type RefObject, useEffect, useLayoutEffect, useRef } from "react";

import { type Address, inPanel, keyOfPanel, withPanel } from "../address.ts";
import { AssetPanel } from "../asset/asset-panel.tsx";
import { go, readCurrentAddress } from "../navigation.tsx";
import { focusPanel } from "../side-panel.tsx";
import { dropEdit, isBeingEdited } from "../use-edit.ts";
import { isInView } from "../use-edit-focus.ts";
import { isFocusLost } from "./focus-back.ts";
import { type JudgedPack, PackPanel } from "./pack-panel.tsx";
import { openerOf } from "./pack-panel-steps.ts";
import { purchaseIdOf } from "./purchase.tsx";
import type { ShownPanel } from "./shown-panel.ts";

export interface SidePanelsProps {
  /** From `useShownPanel` for the library or a pack. */
  readonly panel: ShownPanel;
  /** The pack of the page, once it was read. The library has none. */
  readonly pack?: JudgedPack | null;
}

/** The open asset or the panel of the pack, of which only one is there (spec §11, AC-U212). */
export function SidePanels({ panel, pack = null }: SidePanelsProps) {
  const { address, shown, question } = panel;
  const inside = inPanel(shown);
  const top = useRef<HTMLDivElement>(null);
  const isBack = useTypedBefore(pack);
  useFocusOfPanel(top, panel, isBack);
  const open = { top, unsaved: question, onClose: () => go(withPanel(address, undefined)) };
  return (
    <>
      <AssetPanel
        {...open}
        id={inside?.kind === "asset" ? inside.value : undefined}
        address={address}
      />
      {inside?.kind === "pack" && pack !== null && <PackPanel {...open} {...pack} panel={panel} />}
    </>
  );
}

/**
 * Shows again what was typed about the pack before a look at another page. The ref says that the
 * panel came by itself.
 */
function useTypedBefore(judged: JudgedPack | null): RefObject<boolean> {
  const isBack = useRef(false);
  const id = judged?.pack.id;
  const hasLicense = judged?.pack.license != null;
  // Without a license nothing can be said about a purchase, so nobody would see it (spec §7).
  useLayoutEffect(() => {
    if (id !== undefined && !hasLicense) dropEdit(purchaseIdOf(id));
  }, [id, hasLicense]);
  useLayoutEffect(() => {
    const address = readCurrentAddress();
    if (id === undefined || inPanel(address) !== undefined) return;
    const isForm = isBeingEdited(id);
    if (!isForm && !isBeingEdited(purchaseIdOf(id))) return;
    isBack.current = true;
    const back: Address = isForm
      ? { ...address, edit: true }
      : withPanel(address, { kind: "pack", value: id });
    go(back, { isReplacing: true });
  }, [id]);
  return isBack;
}

/**
 * Moves the focus into a panel that a person opens. A reload opens the same one and leaves the focus
 * alone. That of an asset goes back to its cell (`useFocusBack`), and that of the pack to its button.
 */
function useFocusOfPanel(
  top: RefObject<HTMLElement | null>,
  { shown, question }: ShownPanel,
  isBack: RefObject<boolean>,
): void {
  const last = useRef(shown);
  const isAsked = question !== null;
  useEffect(() => {
    const { current: before } = last;
    last.current = shown;
    if (keyOfPanel(shown) === keyOfPanel(before)) return;
    const isOpen = inPanel(shown) !== undefined;
    // The question has it already.
    if (isOpen && !isBack.current && !isAsked) focusPanel(top.current, shown.edit);
    isBack.current = false;
    if (isOpen) return;
    if (inPanel(before)?.kind === "pack") focusOpener(before.edit === true && !before.info);
    // An asset that was closed while something else waited for it has no way back to its cell.
    else if (document.activeElement === document.body) focusPage();
  }, [top, shown, isAsked, isBack]);
}

/** The button that opened the panel of the pack, or the page when nobody sees that (AC-U194). */
function focusOpener(isForForm: boolean): void {
  const opener = openerOf(isForForm);
  // Who went on with something else is not called back.
  if (!isFocusLost() && document.activeElement !== opener) return;
  if (opener !== null && isInView(opener)) opener.focus({ preventScroll: true });
  else focusPage();
}

const focusPage = (): void => document.querySelector("main")?.focus({ preventScroll: true });
