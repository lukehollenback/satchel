import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { createContext, type RefObject, useContext, useMemo, useRef, useState } from "react";

import { type Address, type Info, inPanel, keyOfPanel, withPanel } from "../address.ts";
import { go, goBackTo, readCurrentAddress } from "../navigation.tsx";
import { focusQuestion } from "../side-panel.tsx";
import { discardEdit, useHasTyped } from "../use-edit.ts";
import { idOfTag, isSamePanel } from "./group.ts";
import { purchaseIdOf } from "./purchase.tsx";

/** The panel beside the library (spec §11, "The side panels"). */
export interface ShownPanel {
  /** With the panel that is asked for. */
  readonly address: Address;
  /** With the panel that is really there. */
  readonly shown: Address;
  /** The same as long as one thing is shown, also under a new name. Undefined without a panel. */
  readonly turn: string | undefined;
  /** What the person has to answer before the one that is asked for takes its place. */
  readonly question: { readonly onKeep: () => void; readonly onDiscard: () => void } | null;
  /** The button that opened it last. */
  readonly opener: RefObject<HTMLElement | null>;
}

/**
 * The panel in which something was typed stays until the person has said what becomes of it, also when
 * the address has another one already (AC-U177, AC-U213). Until then nothing else begins.
 */
export function useShownPanel(address: Address): ShownPanel {
  const client = useQueryClient();
  const opener = useRef<HTMLElement>(null);
  const [last, setLast] = useState(() => ({ address, turn: keyOfPanel(address) }));
  const [asked, before] = [keyOfPanel(address), keyOfPanel(last.address)];
  const isSame = isSamePanel(before, asked);
  const left = isSame || asked === undefined ? [] : editsIn(client, last.address);
  const isLeftTyped = useHasTyped(left);
  const shown = isLeftTyped ? last.address : address;
  const turn = isLeftTyped || isSame ? last.turn : asked;
  if (keyOfPanel(shown) !== before) setLast({ address: shown, turn });
  return useMemo(() => {
    const question = {
      onKeep: () => goBackTo(withPanel(readCurrentAddress(), inPanel(shown))),
      onDiscard: () => editsIn(client, shown).forEach(discardEdit),
    };
    return { address, shown, turn, question: isLeftTyped ? question : null, opener };
  }, [client, address, shown, turn, isLeftTyped]);
}

/** What can be typed in a panel is kept under these. */
function editsIn(client: QueryClient, address: Address): readonly string[] {
  const shown = inPanel(address);
  if (shown === undefined || shown.kind === "license") return [];
  const id = shown.kind === "tag" ? idOfTag(client, shown.value) : shown.value;
  if (id === undefined) return [];
  return shown.kind === "pack" ? [id, purchaseIdOf(id)] : [id];
}

const PanelContext = createContext<ShownPanel | null>(null);

/** Goes around everything that opens a panel. */
export const PanelProvider = PanelContext.Provider;

/** Opens the info of something, and closes it again. Says whether it is there now. */
export function useInfo(info: Info): {
  readonly isShown: boolean;
  readonly toggle: (by: HTMLElement) => void;
} {
  const panel = useContext(PanelContext);
  if (panel === null) throw new Error("A button for an info needs a PanelProvider around it.");
  const isShown = keyOfPanel(panel.shown) === keyOfInfo(info);
  return {
    isShown,
    toggle: (by) => {
      if (panel.question !== null) {
        focusQuestion();
        return;
      }
      if (!isShown) panel.opener.current = by;
      go(withPanel(readCurrentAddress(), isShown ? undefined : info));
    },
  };
}

/** As `keyOfPanel` says it for an address. */
export const keyOfInfo = ({ kind, value }: Info): string => `${kind}:${value}`;
