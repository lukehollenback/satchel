import { type RefObject, useLayoutEffect, useRef, useState } from "react";

import { mainOf } from "./view.ts";

/** Whether the keyboard would begin anew, because what had the focus is gone. */
function isFocusLost(): boolean {
  return document.activeElement === null || document.activeElement.matches("body, main");
}

/**
 * Gives the focus back to the cell of the asset that was open when its panel closes (AC-U91).
 * Returns the id of the cell that has to be in the page for that, however far it is from the view.
 */
export function useFocusBack(
  list: RefObject<HTMLElement | null>,
  openId: string | undefined,
): string | null {
  const [keptId, setKeptId] = useState(openId ?? null);
  if (openId !== undefined && openId !== keptId) setKeptId(openId);
  const wasOpen = useRef(openId !== undefined);
  useLayoutEffect(() => {
    const isClosed = wasOpen.current && openId === undefined;
    wasOpen.current = openId !== undefined;
    // Who went on with something else is not called back.
    if (!isClosed || !isFocusLost() || list.current === null) return;
    const cell = list.current.querySelector<HTMLElement>(`[data-asset="${keptId}"]`);
    (cell ?? mainOf(list.current)).focus({ preventScroll: true });
    cell?.scrollIntoView({ block: "nearest" });
  }, [list, openId, keptId]);
  return openId ?? keptId;
}
