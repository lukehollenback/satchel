import { type KeyboardEvent as ReactKeyboardEvent, useEffect } from "react";

import { type Address, idInPanel, withPanel } from "../address.ts";
import { go } from "../navigation.tsx";
import { isPanelFilledIn } from "../side-panel.tsx";
import type { Direction } from "./layout.ts";

const ARROWS: Readonly<Record<string, Direction>> = {
  ArrowLeft: "left",
  ArrowRight: "right",
  ArrowUp: "up",
  ArrowDown: "down",
};

/** What an arrow key asks for on a cell, or null for every other key and place (AC-U25). */
export function readArrow(
  event: ReactKeyboardEvent,
): { readonly assetId: string; readonly direction: Direction } | null {
  const direction = ARROWS[event.key];
  const assetId = (event.target as Element).closest<HTMLElement>("[data-asset]")?.dataset.asset;
  const hasModifier = event.shiftKey || event.altKey || event.ctrlKey || event.metaKey;
  return direction === undefined || assetId === undefined || hasModifier
    ? null
    : { assetId, direction };
}

/** Where a person types text, so that `/` is a letter and Escape belongs to the field. */
const TYPING_IN = 'textarea, [contenteditable], input:not([type="range"], [type="checkbox"])';
/** What is filled in here has keys of its own. */
const FILLED_IN = "form *";

/** The keys of the library and of a pack: `/` for the search, Escape for the panel (AC-U25). */
export function useLibraryKeys(address: Address): void {
  useEffect(() => {
    const press = (event: KeyboardEvent): void => {
      const isTyping =
        event.target instanceof Element && event.target.matches(`${TYPING_IN}, ${FILLED_IN}`);
      const hasModifier = event.ctrlKey || event.metaKey || event.altKey;
      // What lies over the page, such as the login, has the keys for itself.
      const isBelow = document.querySelector(":modal, :popover-open") !== null;
      if (event.defaultPrevented || isTyping || hasModifier || isBelow) return;
      if (event.key === "/") {
        event.preventDefault();
        document.querySelector<HTMLInputElement>("input[type=search]")?.focus();
      }
      if (event.key !== "Escape" || idInPanel(address) === undefined) return;
      // Wherever the focus is.
      if (!isPanelFilledIn()) go(withPanel(address, undefined));
    };
    addEventListener("keydown", press);
    return () => removeEventListener("keydown", press);
  }, [address]);
}
