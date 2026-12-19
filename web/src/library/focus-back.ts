import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";

import { type Address, idInPanel } from "../address.ts";
import { isSeen, mainOf } from "./view.ts";

/** Whether the keyboard would begin anew, because what had the focus is gone. */
export function isFocusLost(): boolean {
  return document.activeElement === null || document.activeElement.matches("body, main");
}

export interface FocusBackOptions {
  readonly list: RefObject<HTMLElement | null>;
  /** The library or the pack, with what is open in it. */
  readonly address: Address;
  /** Told after a scroll, because the browser tells of it only when the list has moved again. */
  readonly notePlace: () => void;
  /** Keeps the asset that had the focus for the list that takes the place of this one. */
  readonly lastFocus: RefObject<string | null>;
  /** Whether the place where the list begins is still to be reached. */
  readonly isSeeking: RefObject<boolean>;
  /** Where the cells are. Another one means that they were placed anew. */
  readonly placed: unknown;
}

/**
 * Gives the focus back to the cell of the asset that was open when its panel closes (AC-U91), and to
 * the cell that had it in the last list (AC-U192). Returns the id of the cell that has to be in the
 * page for that, however far it is from the view.
 */
export function useFocusBack(options: FocusBackOptions): string | null {
  const { list, address, notePlace } = options;
  const openId = address.asset;
  const hasPanel = idInPanel(address) !== undefined;
  const handedId = useHandedFocus(options);
  const [keptId, setKeptId] = useState(openId ?? null);
  if (openId !== undefined && openId !== keptId) setKeptId(openId);
  const wasOpen = useRef(openId !== undefined);
  useLayoutEffect(() => {
    const isClosed = wasOpen.current && openId === undefined;
    wasOpen.current = openId !== undefined;
    // The pack can be there in its place. Who went on with something else is not called back.
    if (!isClosed || hasPanel || !isFocusLost() || list.current === null) return;
    const cell = list.current.querySelector<HTMLElement>(`[data-asset="${keptId}"]`);
    (cell ?? mainOf(list.current)).focus({ preventScroll: true });
    // What can be seen stays where it is, also when the edge of the view cuts it (AC-U165).
    if (cell === null || isSeen(cell)) return;
    cell.scrollIntoView({ block: "nearest" });
    notePlace();
  }, [list, openId, hasPanel, keptId, notePlace]);
  return handedId ?? openId ?? keptId;
}

/** The asset whose cell gets the focus that it had in the last list, until that has happened. */
function useHandedFocus(options: FocusBackOptions): string | null {
  const { list, lastFocus, isSeeking, placed } = options;
  const [wantedId, setWantedId] = useState<string | null>(null);
  useLayoutEffect(() => {
    const element = list.current;
    if (element === null) return;
    setWantedId(lastFocus.current);
    lastFocus.current = null;
    return () => {
      const { activeElement } = document;
      if (!(activeElement instanceof HTMLElement) || !element.contains(activeElement)) return;
      lastFocus.current = activeElement.dataset.asset ?? null;
      mainOf(element).focus({ preventScroll: true });
    };
  }, [list, lastFocus]);
  // The cells come one step after the list, and those far down with a later part of it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the cell can be there when they were placed.
  useEffect(() => {
    // Until then, nobody can say which cells are in view.
    if (wantedId === null || list.current === null || isSeeking.current) return;
    // Who went on with something else is not called back.
    if (!isFocusLost()) {
      setWantedId(null);
      return;
    }
    const cell = list.current.querySelector<HTMLElement>(`[data-asset="${wantedId}"]`);
    // Before they are placed, there is none at all.
    if (cell === null && list.current.querySelector("[data-asset]") === null) return;
    // The focus is never on what nobody sees (AC-U194), so out of view the page keeps it.
    if (cell !== null && isSeen(cell)) cell.focus({ preventScroll: true });
    setWantedId(null);
  }, [list, wantedId, isSeeking, placed]);
  return wantedId;
}
