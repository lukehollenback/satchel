import { type RefObject, useLayoutEffect } from "react";

/**
 * When this part of the page goes away with the focus in it, as a button does that is gone once it
 * was used, the keyboard goes on at `next`. Without one, that is the nearest part around it that can
 * take the focus, or else the start of the page (AC-U130). Who is somewhere else stays there. What a
 * person looks at can be elsewhere when an answer takes the part away, so a `next` that only tells
 * something is not scrolled to with `keepsView`.
 */
export function useFocusHandedOn(
  place: RefObject<HTMLElement | null>,
  next?: RefObject<HTMLElement | null>,
  keepsView = false,
): void {
  useLayoutEffect(() => {
    const leaving = place.current;
    // Runs before it is taken out, so it still has its place and the focus.
    return () => {
      if (!leaving?.contains(document.activeElement)) return;
      if (next !== undefined) {
        next.current?.focus({ preventScroll: keepsView });
        return;
      }
      const around = leaving.parentElement?.closest<HTMLElement>('[tabindex="-1"]');
      // What a person looks at stays where it is.
      (around ?? document.querySelector("main"))?.focus({ preventScroll: true });
    };
  }, [place, next, keepsView]);
}
