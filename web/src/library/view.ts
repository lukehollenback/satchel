import { type RefObject, useCallback, useLayoutEffect, useState } from "react";

/** How far around the view something is in the page already (spec §11). */
const MARGIN = 400;
/** The view is told in steps, so that not each pixel of scrolling draws anew. */
const STEP = 50;

/** The part of an element that has to be drawn, in pixels from its top. */
export interface View {
  readonly width: number;
  readonly top: number;
  readonly bottom: number;
}

/**
 * How far the view begins below the top of the element. Negative while that is not reached. The view
 * begins below the bars that lie over the page.
 */
export function scrolledInto(element: HTMLElement): number {
  const main = mainOf(element);
  const covered = Number.parseFloat(getComputedStyle(main).scrollPaddingTop) || 0;
  return main.getBoundingClientRect().top + covered - element.getBoundingClientRect().top;
}

/** Every page scrolls inside its `main`. */
export function mainOf(element: HTMLElement): HTMLElement {
  const main = element.closest("main");
  if (main === null) throw new Error("Only what is in a page can be scrolled to.");
  return main;
}

function readView(element: HTMLElement): View {
  const top = scrolledInto(element);
  const bottom = top + mainOf(element).clientHeight;
  return {
    width: element.clientWidth,
    top: Math.ceil((top - MARGIN) / STEP) * STEP,
    bottom: Math.floor((bottom + MARGIN) / STEP) * STEP,
  };
}

/**
 * Follows what can be seen of an element. Null before it is in the page. `look` is for who has just
 * scrolled, and would show the wrong part until the browser tells that.
 */
export function useView(ref: RefObject<HTMLElement | null>): {
  readonly view: View | null;
  readonly look: () => void;
} {
  const [view, setView] = useState<View | null>(null);
  const look = useCallback(() => {
    if (ref.current === null) return;
    const now = readView(ref.current);
    setView((before) =>
      before?.width === now.width && before.top === now.top && before.bottom === now.bottom
        ? before
        : now,
    );
  }, [ref]);
  useLayoutEffect(() => {
    const element = ref.current;
    if (element === null) return;
    const main = mainOf(element);
    look();
    const sizes = new ResizeObserver(look);
    sizes.observe(element);
    sizes.observe(main);
    // What is above it in there can open and close.
    if (element.parentElement !== null) sizes.observe(element.parentElement);
    main.addEventListener("scroll", look, { passive: true });
    return () => {
      sizes.disconnect();
      main.removeEventListener("scroll", look);
    };
  }, [ref, look]);
  return { view, look };
}
