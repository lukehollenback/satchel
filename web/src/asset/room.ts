import { type RefObject, useLayoutEffect, useState, useSyncExternalStore } from "react";

import type { Size } from "../library/read-preview.ts";

/** How large the inside of an element is, or null before it is in the page. */
export function useRoom(ref: RefObject<HTMLElement | null>): Size | null {
  const [room, setRoom] = useState<Size | null>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (element === null) return;
    const measure = (): void => {
      const { clientWidth: width, clientHeight: height } = element;
      setRoom((last) =>
        last?.width === width && last.height === height ? last : { width, height },
      );
    };
    measure();
    const sizes = new ResizeObserver(measure);
    sizes.observe(element);
    return () => sizes.disconnect();
  }, [ref]);
  return room;
}

function subscribe(listener: () => void): () => void {
  addEventListener("resize", listener);
  return () => removeEventListener("resize", listener);
}

/** How many real pixels one pixel of the page has. The zoom of the browser changes it. */
export function useDensity(): number {
  return useSyncExternalStore(subscribe, () => devicePixelRatio);
}
