import { useLayoutEffect, useRef } from "react";

import { inPanel, withPanel } from "../address.ts";
import { go, goBackTo, readCurrentAddress } from "../navigation.tsx";
import { focusPanelField, focusQuestion } from "../side-panel.tsx";
import { endUntouchedEdit, isBeingEdited, useEditState } from "../use-edit.ts";
import { purchaseIdOf } from "./purchase.tsx";
import { editsOfPack, type ShownPanel } from "./shown-panel.ts";

// What opens and closes the panel of a pack (spec §11, AC-U212, AC-U213).

/** "Edit" in the head of the pack, wherever the focus goes from it or back to it. */
export const HEAD_EDIT = ".pack-acts > [data-edit]";
const HEAD_INFO = ".pack-acts > [aria-expanded]";

const infoOf = (packId: string) => ({ kind: "pack", value: packId }) as const;

/** "Info" in the head. The second press closes the panel. */
export function toggleInfo({ address, shown, question }: ShownPanel, packId: string): void {
  if (question !== null) focusQuestion();
  else go(withPanel(address, inPanel(shown)?.value === packId ? undefined : infoOf(packId)));
}

/** "Edit" in the head and in the panel. It asks for the form, which then begins with its panel. */
export function editPack({ address, shown, question }: ShownPanel, packId: string): void {
  const isShown = inPanel(shown)?.value === packId;
  if (isShown && isBeingEdited(packId)) {
    question?.onKeep();
    focusPanelField();
  } else if (question !== null) {
    focusQuestion();
  } else {
    // The info is there again after the form, and back closes both.
    const below = withPanel(address, isShown ? infoOf(packId) : undefined);
    go({ ...below, edit: true }, { isReplacing: isShown });
  }
}

/**
 * Begins the form when the panel `wantsForm`, and leads away from it once it was saved or cancelled.
 * Says whether the fields are there. However the panel goes away, only what was typed is kept.
 */
export function useFormInPanel(packId: string, wantsForm: boolean): boolean {
  const { isOpen, open } = useEditState(packId);
  const hasBegun = useRef(false);
  useLayoutEffect(() => {
    if (wantsForm && !isOpen) {
      if (hasBegun.current) {
        const { edit: _, ...below } = readCurrentAddress();
        goBackTo(below);
      } else {
        endUntouchedEdit(purchaseIdOf(packId));
        open();
      }
    }
    hasBegun.current = wantsForm && isOpen;
  });
  useLayoutEffect(() => () => editsOfPack(packId).forEach(endUntouchedEdit), [packId]);
  return isOpen;
}

/** The button in the head that opened the panel. */
export const openerOf = (isForForm: boolean): HTMLElement | null =>
  document.querySelector<HTMLElement>(isForForm ? HEAD_EDIT : HEAD_INFO);
