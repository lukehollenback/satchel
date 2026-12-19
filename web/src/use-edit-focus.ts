import { type RefObject, useEffect, useLayoutEffect, useRef } from "react";

/**
 * The first field when a person begins to edit, and "Edit" again when they are done. `inside` is in
 * the part of the page that has both, and `around` is the selector of that part. A change of `id`
 * gives the focus to nothing, because something else is shown then. Who scrolled away from the form
 * while it was saved stays there, with the focus on "Edit".
 */
export function useEditFocus(
  inside: RefObject<HTMLElement | null>,
  around: string,
  id: string,
  isEditing: boolean,
): void {
  const before = useRef({ id, isEditing });
  const isFormSeen = useRef(true);
  useLayoutEffect(() => {
    const form = inside.current?.closest(around)?.querySelector("form");
    if (!isEditing || !form) return;
    isFormSeen.current = true;
    const views = new IntersectionObserver(([last]) => {
      isFormSeen.current = last?.isIntersecting ?? true;
    });
    views.observe(form);
    // At once, so that it does not tell that the form went away when it closes.
    return () => views.disconnect();
  }, [inside, around, isEditing]);
  useEffect(() => {
    const last = before.current;
    before.current = { id, isEditing };
    if (last.id !== id || last.isEditing === isEditing) return;
    const part = inside.current?.closest(around);
    const focused = document.activeElement;
    // Who went on elsewhere while it was saved stays there.
    if (focused !== document.body && !part?.contains(focused)) return;
    part
      ?.querySelector<HTMLElement>(isEditing ? "form input" : "[data-edit]")
      ?.focus({ preventScroll: !isEditing && !isFormSeen.current });
  }, [inside, around, id, isEditing]);
}
