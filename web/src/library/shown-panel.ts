import { useState } from "react";

import { type Address, type InPanel, inPanel, keyOfPanel, withPanel } from "../address.ts";
import { goBackTo, readCurrentAddress } from "../navigation.tsx";
import { discardEdit, useHasTyped } from "../use-edit.ts";
import { purchaseIdOf } from "./purchase.tsx";

/** What can be typed in the panel of a pack is kept under these. */
export const editsOfPack = (packId: string): readonly string[] => [packId, purchaseIdOf(packId)];

/** The panel beside the library or a pack. */
export interface ShownPanel {
  /** With the panel that is asked for. */
  readonly address: Address;
  /** With the panel that is really there. */
  readonly shown: Address;
  /** What the person has to answer before the one that is asked for takes its place. */
  readonly question: { readonly onKeep: () => void; readonly onDiscard: () => void } | null;
}

/**
 * The panel in which something was typed stays until the person has said what becomes of it, also when
 * the address has another one already (spec §11, AC-U177, AC-U213). Until then nothing else begins.
 */
export function useShownPanel(address: Address): ShownPanel {
  const [last, setLast] = useState(address);
  const asked = inPanel(address);
  const before = inPanel(last);
  const isReplaced = asked !== undefined && keyOfPanel(address) !== keyOfPanel(last);
  const left = isReplaced && before !== undefined ? editsIn(before) : [];
  const isLeftTyped = useHasTyped(left);
  // The form of a pack takes the place of that of its purchase.
  const covered = address.edit && address.id !== undefined ? [purchaseIdOf(address.id)] : [];
  const isCoveredTyped = useHasTyped(covered);
  const shown = isLeftTyped ? last : isCoveredTyped ? withPanel(address, asked) : address;
  if (!isSamePanel(shown, last)) setLast(shown);
  if (!isLeftTyped && !isCoveredTyped) return { address, shown, question: null };
  return {
    address,
    shown,
    question: {
      onKeep: () => {
        const { asset, info, edit } = shown;
        const closed = withPanel(readCurrentAddress(), undefined);
        goBackTo({
          ...closed,
          ...(asset === undefined ? {} : { asset }),
          ...(info ? { info } : {}),
          ...(edit ? { edit } : {}),
        });
      },
      onDiscard: () => (isLeftTyped ? left : covered).forEach(discardEdit),
    },
  };
}

const editsIn = ({ kind, value }: InPanel): readonly string[] =>
  kind === "pack" ? editsOfPack(value) : [value];

const isSamePanel = (one: Address, other: Address): boolean =>
  keyOfPanel(one) === keyOfPanel(other) &&
  (one.info === undefined) === (other.info === undefined) &&
  one.edit === other.edit;
