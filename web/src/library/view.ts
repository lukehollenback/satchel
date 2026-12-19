import { type RefObject, useCallback, useLayoutEffect, useState } from "react";

/** How far around the view something is in the page already (spec §11). */
const MARGIN = 400;
/** The view is told in steps, so that not each pixel of scrolling draws anew. */
const STEP = 50;

/** The part of an element that has to be drawn, in pixels from its top. */
export interface View {
  /** As wide as it is without the panel of an asset beside it. */
  readonly width: number;
  readonly top: number;
  readonly bottom: number;
}

/** The part of an element that a person can see, in pixels from its top. */
export interface Span {
  readonly top: number;
  readonly bottom: number;
}

/** Where the view of the page begins and ends in the element. It begins below the bars over the page. */
export function spanInView(element: Element): Span {
  const main = mainOf(element);
  const covered = Number.parseFloat(getComputedStyle(main).scrollPaddingTop) || 0;
  const start = main.getBoundingClientRect().top - element.getBoundingClientRect().top;
  return { top: start + covered, bottom: start + main.clientHeight };
}

/** Where the line above the cells ends, which stays in view and lies over them, in the same way. */
export function lineEnd(element: Element): number {
  const line = mainOf(element).querySelector(".bar");
  if (line === null) return 0;
  return line.getBoundingClientRect().bottom - element.getBoundingClientRect().top;
}

/** How far the view begins below the top of the element. Negative while that is not reached. */
export const scrolledInto = (element: Element): number => spanInView(element).top;

/**
 * How far it is below the top of what is scrolled, wherever the view is. Without what the bars
 * cover, because the page makes room for a line in the header, which comes and goes.
 */
export const placeInPage = (element: Element): number =>
  mainOf(element).scrollTop - scrolledInto(element);

/** The first thing above the list that can be seen, without the bars, which stay in view. */
export function firstAbove(list: HTMLElement): Element | null {
  const main = mainOf(list);
  const top = list.getBoundingClientRect().top + scrolledInto(list);
  for (const part of main.children) {
    if (part.contains(list)) break;
    if (part.getBoundingClientRect().bottom <= top) continue;
    if (getComputedStyle(part).position !== "static") continue;
    for (const thing of part.querySelectorAll("*")) {
      if (thing.childElementCount > 0) continue;
      const { height, bottom } = thing.getBoundingClientRect();
      if (height > 0 && bottom > top) return thing;
    }
  }
  return null;
}

/** Whether any of it can be seen. */
export function isSeen(element: Element): boolean {
  const { top, bottom } = spanInView(element);
  return top < element.getBoundingClientRect().height && bottom > 0;
}

/** Every page scrolls inside its `main`. */
export function mainOf(element: Element): HTMLElement {
  const main = element.closest("main");
  if (main === null) throw new Error("Only what is in a page can be scrolled to.");
  return main;
}

/**
 * Everything in the page, so that the list learns of it when something above it opens or closes. The
 * list itself can keep its size then, and only have another place.
 */
export function observePage(element: HTMLElement, sizes: ResizeObserver): void {
  for (const part of mainOf(element).children) sizes.observe(part);
}

/** What holds the page and the panel of an asset beside it. */
export function windowOf(element: HTMLElement): HTMLElement {
  return mainOf(element).parentElement as HTMLElement;
}

function readView(element: HTMLElement): View {
  const main = mainOf(element);
  const { top, bottom } = spanInView(element);
  return {
    // What the page gave to the panel counts too, so that its coming and going changes nothing.
    width: element.clientWidth + windowOf(element).clientWidth - main.offsetWidth,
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
    observePage(element, sizes);
    main.addEventListener("scroll", look, { passive: true });
    return () => {
      sizes.disconnect();
      main.removeEventListener("scroll", look);
    };
  }, [ref, look]);
  return { view, look };
}
