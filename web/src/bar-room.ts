import { type RefObject, useLayoutEffect } from "react";

import { useRoom } from "./asset/room.ts";

/**
 * Keeps as much room below the page as the bar takes that stays in view there, so that it never
 * covers the focus. The styles read it as `--bar-room`.
 */
export function useBarRoom(bar: RefObject<HTMLElement | null>): void {
  const height = useRoom(bar)?.height ?? 0;
  useLayoutEffect(() => {
    const main = bar.current?.closest("main");
    return () => void main?.style.removeProperty("--bar-room");
  }, [bar]);
  useLayoutEffect(() => {
    const main = bar.current?.closest("main");
    main?.style.setProperty("--bar-room", `${height}px`);
    const field = document.activeElement;
    if (bar.current === null || !field?.matches("input, textarea")) return;
    // It grew over the field in which the person types.
    const [over, under] = [bar.current.getBoundingClientRect(), field.getBoundingClientRect()];
    const isCovered = under.bottom > over.top && under.top < over.bottom;
    if (isCovered) field.scrollIntoView({ block: "nearest" });
  }, [bar, height]);
}
