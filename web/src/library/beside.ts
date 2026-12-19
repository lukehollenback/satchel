import { type RefObject, useLayoutEffect, useState } from "react";

import { useSmallWindow } from "../small-window.ts";
import type { PanelPlace } from "./shelf-places.ts";
import { windowOf } from "./view.ts";

/** What a list knows about the panel of the open asset. */
export interface Beside {
  readonly panel: PanelPlace;
  /**
   * The asset whose opening brought the panel, as long as that is beside the list. Those that are
   * opened after it move nothing.
   */
  readonly openedId: string | null;
  /** The asset that is open, and the last one in the moment in which its panel goes away. */
  readonly openId: string | null;
}

/**
 * Follows the open asset one step later and before anything is drawn. So a list knows where the asset
 * was when its columns come and go, and can keep it there (AC-U165).
 */
export function useBeside(openId: string | undefined): Beside {
  const isSmall = useSmallWindow();
  const [last, setLast] = useState({ openedId: openId, openId });
  useLayoutEffect(() => {
    setLast((before) => {
      if (before.openId === openId) return before;
      return { openedId: openId && (before.openedId ?? openId), openId };
    });
  }, [openId]);
  const openedId = isSmall ? undefined : last.openedId;
  return {
    panel: isSmall ? "over" : openedId === undefined ? "closed" : "beside",
    openedId: openedId ?? null,
    openId: openId ?? last.openId ?? null,
  };
}

/** The class of the page, which makes room for the panel at the same time as the list. */
export const classOfLibrary = ({ panel }: Beside): string =>
  panel === "beside" ? "library beside" : "library";

/**
 * Tells the panel how wide it is, as `--side` on the element that holds the page and the panel:
 * whole pixels, without the gap to the edge of the window. It is there before the panel is, so that
 * nothing moves when that opens. Null while the width is not known.
 */
export function useSide(list: RefObject<HTMLElement | null>, side: number | null): void {
  useLayoutEffect(() => {
    if (list.current === null || side === null) return;
    windowOf(list.current).style.setProperty("--side", `${side}px`);
  }, [list, side]);
}
