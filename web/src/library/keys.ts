import { type KeyboardEvent as ReactKeyboardEvent, useEffect } from "react";

import type { Address } from "../address.ts";
import { go } from "../navigation.tsx";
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
/** What was chosen and typed would be lost with the asset, wherever the focus is (AC-U145). */
const OPEN_FORM = ".asset form";

/** The keys of the library and of a pack: `/` for the search, Escape for the open asset (AC-U25). */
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
      const { asset, ...others } = address;
      const isFillingIn = document.querySelector(OPEN_FORM) !== null;
      if (event.key === "Escape" && asset !== undefined && !isFillingIn) go(others);
    };
    addEventListener("keydown", press);
    return () => removeEventListener("keydown", press);
  }, [address]);
}
