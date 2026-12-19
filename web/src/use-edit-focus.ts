import { type RefObject, useEffect, useRef } from "react";

/** Whether any of it can be seen in what scrolls it, without what the bars over that cover. */
export function isInView(element: Element): boolean {
  const { top, bottom } = element.getBoundingClientRect();
  for (let around = element.parentElement; around !== null; around = around.parentElement) {
    const { overflowY, scrollPaddingTop, scrollPaddingBottom } = getComputedStyle(around);
    if (overflowY !== "auto" && overflowY !== "scroll") continue;
    const view = around.getBoundingClientRect();
    const [above, below] = [scrollPaddingTop, scrollPaddingBottom].map(Number.parseFloat);
    return bottom > view.top + (above || 0) && top < view.bottom - (below || 0);
  }
  return true;
}

/**
 * The first field when a person begins to edit, and "Edit" again when they are done. `inside` is in
 * the part of the page that has both, and `around` is the selector of that part. A change of `id`
 * gives the focus to nothing, because something else is shown then. Who scrolled away from the form
 * while it was saved stays there, with the focus on "Edit". On a page that `keepsPlace`, nothing scrolls
 * to "Edit" at all, and the keyboard goes on at the page when that is not in view. `from` is the
 * selector of another "Edit", outside of that part.
 */
export function useEditFocus(
  inside: RefObject<HTMLElement | null>,
  around: string,
  id: string,
  isEditing: boolean,
  { keepsPlace = false, from }: { readonly keepsPlace?: boolean; readonly from?: string } = {},
): void {
  const before = useRef({ id, isEditing });
  const wasFormSeen = useRef(true);
  if (before.current.isEditing && !isEditing) {
    // It is still in the page now, and no effect comes before it is taken out.
    const form = inside.current?.closest(around)?.querySelector("form");
    if (form) wasFormSeen.current = isInView(form);
  }
  useEffect(() => {
    const last = before.current;
    before.current = { id, isEditing };
    if (last.id !== id || last.isEditing === isEditing) return;
    const part = inside.current?.closest(around);
    const focused = document.activeElement;
    // Who went on elsewhere while it was saved stays there.
    const isFromOutside = isEditing && from !== undefined && focused?.matches(from) === true;
    if (focused !== document.body && !part?.contains(focused) && !isFromOutside) return;
    const next = part?.querySelector<HTMLElement>(isEditing ? "form input" : "[data-edit]");
    if (next && !isEditing && keepsPlace && !isInView(next)) {
      next.closest("main")?.focus({ preventScroll: true });
      return;
    }
    next?.focus({ preventScroll: !isEditing && !wasFormSeen.current });
  }, [inside, around, id, isEditing, keepsPlace, from]);
}
