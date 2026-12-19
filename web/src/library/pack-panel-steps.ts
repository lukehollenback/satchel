import { useLayoutEffect } from "react";

import { type Address, idInPanel, withPanel } from "../address.ts";
import { go, readCurrentAddress } from "../navigation.tsx";
import { focusPanelField } from "../side-panel.tsx";
import { endUntouchedEdit, isBeingEdited } from "../use-edit.ts";
import { purchaseIdOf } from "./purchase.tsx";

// What opens and closes the panel of a pack (spec §11, AC-U212, AC-U213).

/** "Edit" in the head of the pack, wherever the focus goes from it or back to it. */
export const HEAD_EDIT = ".pack-acts > [data-edit]";
const HEAD_INFO = ".pack-acts > [aria-expanded]";

/** The packs whose panel "Edit" in the head opened. It closes with the form. */
const openedForForm = new Set<string>();

export const isOpenedForForm = (packId: string): boolean => openedForForm.has(packId);

/** What can be typed in the panel of a pack is kept under these. */
export const editsOfPack = (packId: string): readonly string[] => [packId, purchaseIdOf(packId)];

/** "Info" in the head. The second press closes the panel. */
export function toggleInfo(address: Address, packId: string): void {
  const isOpen = idInPanel(address) === packId;
  if (!isOpen) openedForForm.delete(packId);
  go(withPanel(address, isOpen ? undefined : packId));
}

/** "Edit" in the head. `begin` shows the fields in the panel. */
export function editInPanel(address: Address, packId: string, begin: () => void): void {
  const isOpen = idInPanel(address) === packId;
  if (isOpen && isBeingEdited(packId)) {
    focusPanelField();
    return;
  }
  if (!isOpen) openedForForm.add(packId);
  begin();
  go(withPanel(address, packId));
}

/** To be called when the panel is gone. Only what was typed is kept. */
export function leavePackPanel(packId: string): void {
  openedForForm.delete(packId);
  for (const id of editsOfPack(packId)) endUntouchedEdit(id);
}

/** Closes a panel that was there for the form alone, as soon as that is saved or cancelled. */
export function useClosingWithForm(packId: string, isEditing: boolean): void {
  useLayoutEffect(() => {
    const address = readCurrentAddress();
    if (isEditing || !isOpenedForForm(packId) || idInPanel(address) !== packId) return;
    go(withPanel(address, undefined), { isReplacing: true });
  }, [packId, isEditing]);
}

/** The button in the head that opened the panel. */
export const openerOf = (packId: string): HTMLElement | null =>
  document.querySelector<HTMLElement>(isOpenedForForm(packId) ? HEAD_EDIT : HEAD_INFO);
